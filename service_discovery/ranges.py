"""Key ranges used as query scopes and shard ownership intervals.

Every range is half-open ``[start, end)`` over ordered integer keys, which maps
naturally onto a key-space shard directory.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Iterable


@dataclass(frozen=True)
class KeyRange:
    """A half-open integer range ``[start, end)``."""

    start: int
    end: int

    def __post_init__(self) -> None:
        # ``bool`` is a subclass of ``int``; reject it explicitly so that
        # ``KeyRange(True, 3)`` cannot silently become ``[1, 3)``.
        if isinstance(self.start, bool) or isinstance(self.end, bool):
            raise TypeError("range bounds must be integers, not bool")
        if not isinstance(self.start, int) or not isinstance(self.end, int):
            raise TypeError("KeyRange bounds must be integers")
        if self.start > self.end:
            raise ValueError(f"invalid range [{self.start}, {self.end}): start > end")

    @property
    def length(self) -> int:
        return self.end - self.start

    def is_empty(self) -> bool:
        return self.start == self.end

    def contains(self, key: int) -> bool:
        return self.start <= key < self.end

    def overlaps(self, other: "KeyRange") -> bool:
        return self.start < other.end and other.start < self.end

    def intersect(self, other: "KeyRange") -> "KeyRange | None":
        """Return the intersection, or ``None`` when the ranges do not overlap."""
        lo = max(self.start, other.start)
        hi = min(self.end, other.end)
        return KeyRange(lo, hi) if lo < hi else None

    # Shorter alias used throughout the aggregation code.
    intersection = intersect

    def subtract(self, other: "KeyRange") -> list["KeyRange"]:
        """Return ``self - other`` as a list of (possibly empty-filtered) ranges."""
        if not self.overlaps(other):
            return [] if self.is_empty() else [self]
        pieces: list[KeyRange] = []
        if other.start > self.start:
            pieces.append(KeyRange(self.start, min(other.start, self.end)))
        if other.end < self.end:
            pieces.append(KeyRange(max(other.end, self.start), self.end))
        return [piece for piece in pieces if not piece.is_empty()]

    def to_pair(self) -> tuple[int, int]:
        return (self.start, self.end)

    @classmethod
    def from_pair(cls, pair: Iterable[int]) -> "KeyRange":
        pair = tuple(pair)
        if len(pair) != 2:
            raise ValueError(f"range pair must have exactly 2 bounds, got {pair!r}")
        return cls(pair[0], pair[1])

    def __str__(self) -> str:  # pragma: no cover - trivial formatting
        return f"[{self.start}, {self.end})"

    def __repr__(self) -> str:
        return f"KeyRange({self.start!r}, {self.end!r})"


def as_range(value: "KeyRange | tuple[int, int] | list[int]") -> KeyRange:
    """Coerce a ``KeyRange`` or a ``(start, end)`` pair into a ``KeyRange``."""
    if isinstance(value, KeyRange):
        return value
    if isinstance(value, (tuple, list)):
        return KeyRange.from_pair(value)
    raise TypeError(f"cannot coerce {type(value).__name__!r} into KeyRange")


def merge_ranges(ranges: Iterable[KeyRange]) -> tuple[KeyRange, ...]:
    """Merge overlapping or directly adjacent ranges, sorted by start."""
    items = sorted(
        (r for r in ranges if r is not None and not r.is_empty()),
        key=lambda r: (r.start, r.end),
    )
    merged: list[KeyRange] = []
    for rng in items:
        if not merged or rng.start > merged[-1].end:
            merged.append(KeyRange(rng.start, rng.end))
        else:
            merged[-1] = KeyRange(merged[-1].start, max(merged[-1].end, rng.end))
    return tuple(merged)


def subtract_many(base: KeyRange, others: Iterable[KeyRange]) -> tuple[KeyRange, ...]:
    """Return ``base`` minus the union of ``others``."""
    current: list[KeyRange] = [base]
    for other in others:
        next_current: list[KeyRange] = []
        for rng in current:
            next_current.extend(rng.subtract(other))
        current = next_current
    return tuple(current)
