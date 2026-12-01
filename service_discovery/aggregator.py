"""Query aggregation and cache-aware negative-result resolution.

The :class:`DiscoveryClient` turns one ``(scope, ShardDirectory)`` query into a
:class:`QueryResult` with three mutually distinguishable outcomes:

* ``EMPTY_CONFIRMED`` — every relevant fragment is covered by qualified,
  explicit-empty evidence (fresh same-version responses or still-corresponding
  cache pieces); the scope may be reused as a negative result.
* ``INSTANCES`` / ``PARTIAL`` — instances were returned; any fragment without
  qualified evidence is listed in ``unknown`` / ``unknown_ranges``.
* ``UNKNOWN`` — no fragment has qualified evidence (all shards timed out / were
  unavailable / answered late or at a mismatched version).

A new negative certificate is written only when the *whole* scope was answered
by fresh, timely, version-consistent explicit-empty responses from every
relevant shard. Partial failures never poison the cache.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from .cache import NegativeResultCache
from .clock import Clock, SystemClock
from .directory import CoveragePiece, ShardDirectory, build_plan
from .errors import ShardError, ShardProtocolError, ShardTimeout, ShardUnavailable
from .model import (
    CacheHitInfo,
    DiscardedEvidence,
    Instance,
    InstanceObservation,
    LateResponse,
    QueryStatus,
    ShardResponse,
    UnknownRange,
    UnknownReason,
)
from .ranges import KeyRange, as_range, merge_ranges, subtract_many
from .transport import CallFailure, CallResponse, ShardCall, ShardTransport


@dataclass(frozen=True)
class QueryResult:
    """Final, caller-facing result of one discovery query."""

    scope: KeyRange
    directory_version: int
    status: QueryStatus
    instances: tuple[Instance, ...] = field(default_factory=tuple)
    observations: tuple[InstanceObservation, ...] = field(default_factory=tuple)
    empty_ranges: tuple[KeyRange, ...] = field(default_factory=tuple)
    unknown: tuple[UnknownRange, ...] = field(default_factory=tuple)
    cache_hits: tuple[CacheHitInfo, ...] = field(default_factory=tuple)
    late: tuple[LateResponse, ...] = field(default_factory=tuple)
    discarded: tuple[DiscardedEvidence, ...] = field(default_factory=tuple)
    cached_certificate_written: bool = False

    @property
    def unknown_ranges(self) -> tuple[KeyRange, ...]:
        """Unknown fragments merged into disjoint, sorted ranges."""
        return merge_ranges(item.range for item in self.unknown)

    @property
    def confirmed_empty(self) -> bool:
        """True only when the entire scope is definitively empty."""
        return self.status is QueryStatus.EMPTY_CONFIRMED

    @property
    def complete(self) -> bool:
        """True when every scope fragment has qualified evidence."""
        return not self.unknown

    def unknown_reason_map(self) -> dict[KeyRange, tuple[str, ...]]:
        return {
            item.range: item.reason_codes()
            for item in self.unknown
        }

    def render(self) -> str:
        """Human-readable deterministic report (used by the demo/CLI)."""
        lines = [
            f"query scope={self.scope} directory_version={self.directory_version} "
            f"status={self.status.value}",
            f"  instances: {len(self.instances)}",
        ]
        for obs in self.observations:
            lines.append(
                f"    - {obs.instance.id} @ {obs.instance.address or '?'} "
                f"from shard={obs.shard_id} range={obs.range}"
            )
        lines.append(f"  confirmed_empty_ranges: {[str(r) for r in self.empty_ranges] or '[]'}")
        lines.append(f"  unknown_ranges: {[str(r) for r in self.unknown_ranges] or '[]'}")
        for item in self.unknown:
            lines.append(
                f"    ? {item.range} shard={item.shard_id} "
                f"reasons={item.reason_codes()}"
                + (f" detail={item.detail}" if item.detail else "")
            )
        if self.cache_hits:
            lines.append("  cache_reuse:")
            for hit in self.cache_hits:
                lines.append(
                    f"    ~ shard={hit.shard_id} reusing {hit.reused_range} "
                    f"(evidence version={hit.evidence_version})"
                )
        if self.late:
            lines.append(f"  late_responses_discarded: {len(self.late)}")
            for late in self.late:
                lines.append(
                    f"    ! shard={late.shard_id} range={late.range} "
                    f"arrived_at={late.arrived_at}s payload_version="
                    f"{late.response.dir_version} empty={late.response.is_empty}"
                )
        if self.discarded:
            lines.append(f"  discarded_evidence: {len(self.discarded)}")
            for disc in self.discarded:
                lines.append(
                    f"    x shard={disc.shard_id} range={disc.range} "
                    f"reasons={[r.value for r in disc.reasons]}"
                )
        lines.append(f"  negative_certificate_written: {self.cached_certificate_written}")
        return "\n".join(lines)


def _failure_reason(error: ShardError) -> UnknownReason:
    if isinstance(error, ShardTimeout):
        return UnknownReason.TIMEOUT
    if isinstance(error, ShardUnavailable):
        return UnknownReason.UNAVAILABLE
    if isinstance(error, ShardProtocolError):
        return UnknownReason.PROTOCOL_ERROR
    return UnknownReason.UNAVAILABLE


class DiscoveryClient:
    """Cache-aware, deadline-aware service discovery client."""

    def __init__(
        self,
        transport: ShardTransport,
        cache: NegativeResultCache | None = None,
        clock: Clock | None = None,
        timeout: float = 5.0,
        cache_ttl: float = 30.0,
    ) -> None:
        self.transport = transport
        # Keep a single time domain: an externally supplied cache already
        # carries its own clock; otherwise the client clock drives both.
        if clock is not None:
            self.clock: Clock = clock
        elif cache is not None:
            self.clock = cache.clock
        else:
            self.clock = SystemClock()
        self.timeout = float(timeout)
        self.cache = cache or NegativeResultCache(clock=self.clock, ttl=cache_ttl)

    def query(
        self,
        scope: KeyRange | tuple[int, int] | list[int],
        directory: ShardDirectory,
        *,
        timeout: float | None = None,
    ) -> QueryResult:
        """Resolve ``scope`` against ``directory``, using and updating the cache."""
        query_scope = as_range(scope)
        if not isinstance(directory, ShardDirectory):
            raise TypeError("directory must be a ShardDirectory instance")
        deadline_timeout = self.timeout if timeout is None else float(timeout)
        now = self.clock.now()

        plan = build_plan(directory, query_scope)

        empty_ranges: list[KeyRange] = []
        observations: list[InstanceObservation] = []
        unknown: list[UnknownRange] = []
        cache_hits: list[CacheHitInfo] = []
        late: list[LateResponse] = []
        discarded: list[DiscardedEvidence] = []
        # Jobs are (coverage piece, actual fragment to fetch live).
        live_jobs: list[tuple[CoveragePiece, KeyRange]] = []

        # --- Cache-first planning: reuse only corresponding evidence. -------
        for piece in plan.pieces:
            fragments = self.cache.find(piece.shard_id, piece.range, now=now)
            if fragments:
                covered = merge_ranges(fragment.covered_range for fragment in fragments)
                for covered_range in covered:
                    empty_ranges.append(covered_range)
                for fragment in fragments:
                    cache_hits.append(
                        CacheHitInfo(
                            shard_id=fragment.shard_id,
                            requested_range=fragment.requested_range,
                            reused_range=fragment.covered_range,
                            evidence_version=fragment.evidence.dir_version,
                            certificate_created_at=fragment.certificate.created_at,
                        )
                    )
                residual = subtract_many(
                    piece.range, [fragment.covered_range for fragment in fragments]
                )
            else:
                residual = (piece.range,)
            for fragment_range in residual:
                live_jobs.append((piece, fragment_range))

        # --- Fragments the directory does not assign to any shard. ----------
        for unassigned_range in plan.unassigned:
            unknown.append(
                UnknownRange(
                    range=unassigned_range,
                    shard_id=None,
                    reasons=(UnknownReason.NO_ASSIGNMENT,),
                    detail="no shard assignment in this directory version",
                )
            )

        # --- Fan out the live fragments through the adapter. ----------------
        for piece, fragment_range in live_jobs:
            call = ShardCall(
                shard_id=piece.shard_id,
                range=fragment_range,
                dir_version=directory.version,
                timeout=deadline_timeout,
                started_at=now,
            )
            outcome = self.transport.fetch(call)
            self._classify_outcome(
                outcome=outcome,
                call=call,
                deadline_timeout=deadline_timeout,
                empty_ranges=empty_ranges,
                observations=observations,
                unknown=unknown,
                late=late,
                discarded=discarded,
            )

        # --- Build the caller-facing result. --------------------------------
        unknown_tuple = tuple(unknown)
        merged_empty = merge_ranges(empty_ranges)
        has_unknown = bool(unknown_tuple)
        if has_unknown:
            status = (
                QueryStatus.PARTIAL
                if observations or merged_empty
                else QueryStatus.UNKNOWN
            )
        elif observations:
            status = QueryStatus.INSTANCES
        else:
            status = QueryStatus.EMPTY_CONFIRMED

        certificate_written = False
        # Write a negative certificate only for a fully fresh, consistent,
        # all-shards-empty answer. Cache-served fragments or partial failures
        # must never produce a new "whole scope is empty" certificate.
        if status is QueryStatus.EMPTY_CONFIRMED and not cache_hits:
            self.cache.remember_empty_query(
                scope=query_scope,
                directory_version=directory.version,
                pieces=plan.pieces,
                now=now,
            )
            certificate_written = True

        return QueryResult(
            scope=query_scope,
            directory_version=directory.version,
            status=status,
            instances=tuple(obs.instance for obs in observations),
            observations=tuple(observations),
            empty_ranges=merged_empty,
            unknown=unknown_tuple,
            cache_hits=tuple(cache_hits),
            late=tuple(late),
            discarded=tuple(discarded),
            cached_certificate_written=certificate_written,
        )

    def _classify_outcome(
        self,
        *,
        outcome: CallResponse | CallFailure,
        call: ShardCall,
        deadline_timeout: float,
        empty_ranges: list[KeyRange],
        observations: list[InstanceObservation],
        unknown: list[UnknownRange],
        late: list[LateResponse],
        discarded: list[DiscardedEvidence],
    ) -> None:
        if isinstance(outcome, CallFailure):
            reason = _failure_reason(outcome.error)
            unknown.append(
                UnknownRange(
                    range=call.range,
                    shard_id=call.shard_id,
                    reasons=(reason,),
                    detail=str(outcome.error),
                )
            )
            return

        response: ShardResponse = outcome.response
        reasons: list[UnknownReason] = []

        # Deadline check uses the adapter's logical arrival time. An outcome at
        # exactly the deadline is still timely.
        is_late = outcome.at > deadline_timeout
        if is_late:
            reasons.append(UnknownReason.LATE_RESPONSE)
        if response.shard_id != call.shard_id:
            reasons.append(UnknownReason.SHARD_MISMATCH)
        if response.dir_version != call.dir_version:
            reasons.append(UnknownReason.VERSION_MISMATCH)

        if reasons:
            detail = (
                f"response arrived at {outcome.at}s, deadline {deadline_timeout}s; "
                f"payload version={response.dir_version}, expected {call.dir_version}"
            )
            unknown.append(
                UnknownRange(
                    range=call.range,
                    shard_id=call.shard_id,
                    reasons=tuple(reasons),
                    detail=detail,
                )
            )
            if is_late:
                late.append(
                    LateResponse(
                        shard_id=call.shard_id,
                        range=call.range,
                        arrived_at=outcome.at,
                        response=response,
                    )
                )
            discarded.append(
                DiscardedEvidence(
                    shard_id=call.shard_id,
                    range=call.range,
                    reasons=tuple(reasons),
                    response=response,
                    detail=detail,
                )
            )
            return

        if response.is_empty:
            empty_ranges.append(call.range)
        else:
            for instance in response.instances:
                observations.append(
                    InstanceObservation(
                        instance=instance,
                        shard_id=call.shard_id,
                        range=call.range,
                    )
                )


def discover(
    scope: KeyRange | tuple[int, int] | list[int],
    directory: ShardDirectory,
    transport: ShardTransport,
    *,
    cache: NegativeResultCache | None = None,
    clock: Clock | None = None,
    timeout: float = 5.0,
    cache_ttl: float = 30.0,
) -> QueryResult:
    """One-shot convenience entry point.

    For repeated queries with cache reuse, construct a :class:`DiscoveryClient`
    once (and optionally pass a shared :class:`NegativeResultCache`).
    """
    client = DiscoveryClient(
        transport,
        cache=cache,
        clock=clock,
        timeout=timeout,
        cache_ttl=cache_ttl,
    )
    return client.query(scope, directory)
