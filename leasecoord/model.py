"""Core domain model for generation leases and publication draining.

A *generation* is an immutable published value version.  A read lease binds
one holder to one generation for a bounded deadline.  When a write starts a
new generation, every outstanding lease of the old generation must be
drained (holder acknowledged deactivation *or* lease reached its deadline)
before the new generation is published.
"""

from __future__ import annotations

import enum
from dataclasses import dataclass, field
from typing import Any


class LeaseState(str, enum.Enum):
    """Lifecycle state of a single read lease."""

    ACTIVE = "active"
    ACKED = "acked"  # holder confirmed it stopped old-generation reads
    EXPIRED = "expired"  # lease deadline reached without confirmation


class PublicationState(str, enum.Enum):
    """Lifecycle state of one write/publication round."""

    DRAINING = "draining"
    PUBLISHED = "published"


class AckOutcome(str, enum.Enum):
    """How the coordinator treated a deactivation acknowledgement."""

    RECORDED = "recorded"  # accepted into the current drain
    DUPLICATE = "duplicate"  # this lease was already acknowledged
    LATE_AFTER_EXPIRY = "late_after_expiry"  # deadline already closed the lease
    STALE_GENERATION = "stale_generation"  # no drain tracks this generation now
    UNKNOWN_LEASE = "unknown_lease"


@dataclass(slots=True)
class Lease:
    """A bounded right to read one immutable generation's value.

    The state fields transition as the protocol progresses
    (active -> acked/expired), so the dataclass is mutable.
    """

    lease_id: str
    holder: str
    generation: int
    issued_at: float
    deadline: float
    state: LeaseState = LeaseState.ACTIVE
    acked_at: float | None = None
    expired_at: float | None = None

    def is_due(self, now: float) -> bool:
        """True when ``now`` is at or past the lease deadline."""
        return now >= self.deadline

    def is_usable(self, now: float) -> bool:
        """True while the lease has not been terminated and time has not run out."""
        return self.state is LeaseState.ACTIVE and now < self.deadline


@dataclass(frozen=True, slots=True)
class LeaseGrant:
    """The result of an immediate lease request.

    ``value`` is the immutable value of the leased generation as published by
    the coordinator; the reader caches it and serves subsequent reads locally.
    """

    lease: Lease
    value: Any

    @property
    def lease_id(self) -> str:
        return self.lease.lease_id

    @property
    def holder(self) -> str:
        return self.lease.holder

    @property
    def generation(self) -> int:
        return self.lease.generation

    @property
    def deadline(self) -> float:
        return self.lease.deadline

    def is_usable(self, now: float) -> bool:
        return self.lease.is_usable(now)


@dataclass(slots=True)
class LeaseWait:
    """A lease request parked while a publication is draining.

    The request is fulfilled with a lease for the *new* generation as soon as
    the publication is determined (published).
    """

    request_id: str
    holder: str
    ttl: float
    requested_at: float
    publication_id: str
    grant: LeaseGrant | None = None

    @property
    def ready(self) -> bool:
        return self.grant is not None

    def result(self) -> LeaseGrant:
        if self.grant is None:
            raise LeaseNotReadyError(
                f"lease request {self.request_id!r} for {self.holder!r} "
                f"(publication {self.publication_id!r}) is not fulfilled yet"
            )
        return self.grant

    def resolve(self, grant: LeaseGrant) -> None:
        self.grant = grant


class LeaseNotReadyError(RuntimeError):
    """Raised when a parked lease request is read before publication."""


class PublicationInProgressError(RuntimeError):
    """Raised when a second write is submitted while one is still draining."""


@dataclass(frozen=True, slots=True)
class RevocationNotice:
    """Coordinator -> holder: stop serving the leased old generation."""

    publication_id: str
    lease_id: str
    holder: str
    generation: int
    sent_at: float
    deadline: float


@dataclass(frozen=True, slots=True)
class DeactivationAck:
    """Holder -> coordinator: the old-generation read cache is stopped."""

    lease_id: str
    holder: str
    generation: int
    sent_at: float


@dataclass(frozen=True, slots=True)
class AckResult:
    """Coordinator's verdict for one acknowledgement message."""

    lease_id: str
    holder: str | None
    outcome: AckOutcome
    at: float
    publication_id: str | None = None
    detail: str = ""

    @property
    def accepted(self) -> bool:
        return self.outcome is AckOutcome.RECORDED


@dataclass(frozen=True, slots=True)
class Event:
    """One immutable timeline record emitted by the coordinator."""

    at: float
    kind: str
    detail: dict[str, Any] = field(default_factory=dict)

    def __str__(self) -> str:  # pragma: no cover - convenience for the CLI
        return f"t={self.at:>6.1f}  {self.kind:<26} {self._format_detail()}"

    def _format_detail(self) -> str:
        parts = [f"{k}={v!r}" for k, v in self.detail.items() if v is not None]
        return "  ".join(parts)


@dataclass(frozen=True, slots=True)
class ReadOutcome:
    """Result of a cache-first read on a :class:`~leasecoord.reader.ReadNode`."""

    status: str  # "cache_hit" | "fresh_grant" | "waiting" | "unavailable"
    value: Any = None
    generation: int | None = None
    lease_id: str | None = None
    source: str | None = None

    @property
    def ok(self) -> bool:
        return self.status in ("cache_hit", "fresh_grant")
