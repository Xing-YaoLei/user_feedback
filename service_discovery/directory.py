"""Shard directory: directory versions, shard ownership ranges, and query plans.

A :class:`ShardDirectory` is one immutable snapshot of the shard assignment at
a given ``version``. Rebalancing produces a *new* directory object with a higher
version; the cache never assumes that a shard identity keeps meaning the same
range across versions.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass

from .errors import ParseError
from .parsing import load_mapping
from .ranges import KeyRange, merge_ranges, subtract_many


@dataclass(frozen=True)
class CoveragePiece:
    """One shard's contribution to a query scope."""

    shard_id: str
    range: KeyRange
    """The fragment of the query scope owned by ``shard_id``."""
    owned_range: KeyRange
    """The shard's full assigned range that produced ``range``."""


@dataclass(frozen=True)
class QueryPlan:
    """The result of mapping a query scope onto a directory version."""

    scope: KeyRange
    version: int
    pieces: tuple[CoveragePiece, ...]
    unassigned: tuple[KeyRange, ...]
    """Scope fragments not owned by any shard in this directory."""

    @property
    def shard_ids(self) -> tuple[str, ...]:
        return tuple(dict.fromkeys(piece.shard_id for piece in self.pieces))


@dataclass(frozen=True)
class ShardDirectory:
    """An immutable shard assignment snapshot at one directory version."""

    version: int
    assignments: Mapping[str, tuple[KeyRange, ...]]

    def __post_init__(self) -> None:
        if isinstance(self.version, bool) or not isinstance(self.version, int):
            raise TypeError("directory version must be an integer")
        if self.version < 0:
            raise ValueError("directory version must be non-negative")
        for shard_id, ranges in self.assignments.items():
            if not isinstance(shard_id, str) or not shard_id:
                raise ValueError("shard ids must be non-empty strings")
            for rng in ranges:
                if not isinstance(rng, KeyRange):
                    raise TypeError(f"assignment for {shard_id!r} contains non-KeyRange: {rng!r}")

    def shard_ids(self) -> tuple[str, ...]:
        return tuple(sorted(self.assignments))

    def plan(self, scope: KeyRange) -> QueryPlan:
        return build_plan(self, scope)


def build_plan(directory: ShardDirectory, scope: KeyRange) -> QueryPlan:
    """Resolve ``scope`` against ``directory`` into coverage pieces.

    Pieces are sorted by their position in the key space (then shard id) so
    that aggregation and tests see a deterministic order.
    """
    pieces: list[CoveragePiece] = []
    assigned_union: list[KeyRange] = []

    for shard_id in sorted(directory.assignments):
        for owned in directory.assignments[shard_id]:
            overlap = scope.intersect(owned)
            if overlap is None:
                continue
            pieces.append(
                CoveragePiece(shard_id=shard_id, range=overlap, owned_range=owned)
            )
            assigned_union.append(owned)

    pieces.sort(key=lambda piece: (piece.range.start, piece.range.end, piece.shard_id))

    unassigned = merge_ranges(subtract_many(scope, assigned_union))
    return QueryPlan(
        scope=scope,
        version=directory.version,
        pieces=tuple(pieces),
        unassigned=unassigned,
    )


def _parse_range_spec(spec: Any, shard_id: str) -> tuple[KeyRange, ...]:
    """Parse a shard's range specification.

    Accepted forms::

        [[0, 100], [100, 200]]          # list of [start, end] pairs
        [{"start": 0, "end": 100}]      # list of objects
        [0, 100]                        # a single [start, end] pair
        {"ranges": [[0, 100]]}          # mapping with a "ranges" list
    """
    if isinstance(spec, Mapping):
        if "ranges" not in spec:
            raise ParseError(
                f"directory shard {shard_id!r} mapping must contain 'ranges'"
            )
        spec = spec["ranges"]

    if not isinstance(spec, (list, tuple)):
        raise ParseError(f"directory shard {shard_id!r} ranges must be a list")

    # A single pair looks like [int, int]; distinguish it from a list of pairs.
    if len(spec) == 2 and all(
        isinstance(bound, int) and not isinstance(bound, bool) for bound in spec
    ):
        return (KeyRange(spec[0], spec[1]),)

    ranges: list[KeyRange] = []
    for index, item in enumerate(spec):
        if isinstance(item, Mapping):
            try:
                start = item["start"]
                end = item["end"]
            except KeyError as exc:
                raise ParseError(
                    f"directory range #{index} for shard {shard_id!r} missing {exc}"
                ) from exc
        elif isinstance(item, (list, tuple)) and len(item) == 2:
            start, end = item
        else:
            raise ParseError(
                f"directory range #{index} for shard {shard_id!r} must be a "
                f"[start, end] pair or {{'start', 'end'}} object, got {item!r}"
            )
        if isinstance(start, bool) or not isinstance(start, int):
            raise ParseError(f"directory range start for {shard_id!r} must be int")
        if isinstance(end, bool) or not isinstance(end, int):
            raise ParseError(f"directory range end for {shard_id!r} must be int")
        ranges.append(KeyRange(start, end))

    if not ranges:
        raise ParseError(f"directory shard {shard_id!r} must own at least one range")
    return tuple(ranges)


def parse_directory(payload: Any) -> ShardDirectory:
    """Parse a shard directory from a mapping or JSON text.

    Schema::

        {"version": 2,
         "shards": {"old-shard": [[0, 100]], "new-shard": [[100, 200]]}}
    """
    data = load_mapping(payload, "shard directory")

    version = data.get("version")
    if isinstance(version, bool) or not isinstance(version, int):
        raise ParseError("directory.version must be an integer")
    if version < 0:
        raise ParseError("directory.version must be non-negative")

    shards = data.get("shards")
    if not isinstance(shards, Mapping) or not shards:
        raise ParseError("directory.shards must be a non-empty object")

    assignments: dict[str, tuple[KeyRange, ...]] = {}
    for shard_id, spec in shards.items():
        if not isinstance(shard_id, str) or not shard_id.strip():
            raise ParseError("directory shard ids must be non-empty strings")
        assignments[shard_id] = _parse_range_spec(spec, shard_id)

    return ShardDirectory(version=version, assignments=assignments)
