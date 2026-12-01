"""Coordinator side: generation publishing with lease draining.

Protocol summary
----------------

* The coordinator always has one *published* generation with an immutable
  value (``generation`` / ``value``).
* ``request_lease`` issues a bounded read lease for the current generation.
  While a write publication is draining, new requests are parked as
  :class:`~leasecoord.model.LeaseWait` and fulfilled only after the new
  generation is published -- with a lease for that new generation.
* ``submit_write`` opens the next generation, snapshots every active lease of
  the old generation, stops issuing old-generation leases, and asks the
  configured notifier to revoke each old lease.
* A publication becomes published exactly when every snapshotted lease is
  either acknowledged (holder stopped old reads) or expired (its deadline was
  reached).  At that instant the current generation/value switch and parked
  waiters receive new-generation leases.
* Late or duplicate acknowledgements are recorded as timeline events and can
  never disturb a later publication's drain, because acks are keyed by lease
  id and each drain only tracks its own snapshot.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from types import MappingProxyType
from typing import Any, Protocol

from .clock import Clock, VirtualClock
from .model import (
    AckOutcome,
    AckResult,
    Event,
    Lease,
    LeaseGrant,
    LeaseState,
    LeaseWait,
    PublicationInProgressError,
    PublicationState,
    RevocationNotice,
)


class Notifier(Protocol):
    """Adapter that delivers revocation notices to holder nodes."""

    def notify_revocation(self, notice: RevocationNotice) -> Any: ...


class UnknownGenerationError(KeyError):
    """Raised when reading a generation the coordinator never published."""


@dataclass(slots=True)
class Publication:
    """One write round: drain the old generation, then publish the next."""

    publication_id: str
    target_generation: int
    value: Any
    started_at: float
    drain_generation: int
    lease_ids: frozenset[str]
    status: PublicationState = PublicationState.DRAINING
    acked_lease_ids: set[str] = field(default_factory=set)
    expired_lease_ids: set[str] = field(default_factory=set)
    waiters: list[LeaseWait] = field(default_factory=list)
    published_at: float | None = None
    publish_reason: str | None = None

    @property
    def is_draining(self) -> bool:
        return self.status is PublicationState.DRAINING

    def outstanding_lease_ids(self) -> frozenset[str]:
        """Lease ids in the drain snapshot not yet acked or expired."""
        done = self.acked_lease_ids | self.expired_lease_ids
        return self.lease_ids - done


class Coordinator:
    """Deterministic coordination object (no threads, no real I/O)."""

    def __init__(
        self,
        clock: Clock | None = None,
        initial_value: Any = "v0",
        initial_generation: int = 0,
        notifier: Notifier | None = None,
    ) -> None:
        self.clock: Clock = clock or VirtualClock()
        self._notifier = notifier
        self._generation = initial_generation
        self._value = initial_value
        self._values_by_generation: dict[int, Any] = {initial_generation: initial_value}
        self._leases: dict[str, Lease] = {}
        self.publications: list[Publication] = []
        self._current_publication: Publication | None = None
        self._drain_by_generation: dict[int, Publication] = {}
        self.events: list[Event] = []
        self._lease_seq = 0
        self._pub_seq = 0
        self._emit(
            "coordinator_init",
            {
                "generation": initial_generation,
                "value": initial_value,
                "at": self.clock.now(),
            },
        )

    # -- inspection ------------------------------------------------------

    @property
    def generation(self) -> int:
        """Latest published generation."""
        return self._generation

    @property
    def value(self) -> Any:
        """Value of the latest published generation."""
        return self._value

    @property
    def now(self) -> float:
        return self.clock.now()

    @property
    def leases(self) -> MappingProxyType[str, Lease]:
        return MappingProxyType(self._leases)

    def get_lease(self, lease_id: str) -> Lease:
        return self._leases[lease_id]

    def read_generation(self, generation: int) -> Any:
        """Return the immutable value of a published generation."""
        try:
            return self._values_by_generation[generation]
        except KeyError as exc:
            raise UnknownGenerationError(generation) from exc

    def active_publication(self) -> Publication | None:
        """The publication currently draining, or ``None``."""
        if (
            self._current_publication is not None
            and self._current_publication.is_draining
        ):
            return self._current_publication
        return None

    def publication_for_drain_generation(
        self, generation: int
    ) -> Publication | None:
        return self._drain_by_generation.get(generation)

    # -- timeline --------------------------------------------------------

    def _emit(self, kind: str, detail: dict[str, Any] | None = None) -> Event:
        event = Event(at=self.clock.now(), kind=kind, detail=dict(detail or {}))
        self.events.append(event)
        return event

    def events_of(self, kind: str) -> list[Event]:
        return [e for e in self.events if e.kind == kind]

    # -- lease issuance --------------------------------------------------

    def request_lease(
        self, holder: str, ttl: float = 10.0
    ) -> LeaseGrant | LeaseWait:
        """Request a read lease for ``holder``.

        Returns a :class:`LeaseGrant` immediately for the current generation,
        or a :class:`LeaseWait` parked on the in-flight publication.  Parked
        requests are resolved with the *new* generation when publishing
        completes.
        """
        if ttl <= 0:
            raise ValueError("ttl must be positive")
        if not holder:
            raise ValueError("holder id must be non-empty")

        active = self.active_publication()
        if active is not None:
            wait = LeaseWait(
                request_id=self._new_id("req"),
                holder=holder,
                ttl=float(ttl),
                requested_at=self.clock.now(),
                publication_id=active.publication_id,
            )
            active.waiters.append(wait)
            self._emit(
                "lease_waiting",
                {
                    "request_id": wait.request_id,
                    "holder": holder,
                    "ttl": ttl,
                    "publication_id": active.publication_id,
                    "drain_generation": active.drain_generation,
                },
            )
            return wait

        return self._issue_lease(
            holder=holder,
            ttl=float(ttl),
            generation=self._generation,
            value=self._value,
        )

    def _new_id(self, prefix: str) -> str:
        if prefix == "lease":
            self._lease_seq += 1
            return f"lease-{self._lease_seq:04d}"
        if prefix == "pub":
            self._pub_seq += 1
            return f"pub-{self._pub_seq:04d}"
        # request ids share a sequence with leases for stable, unique ids
        self._lease_seq += 1
        return f"req-{self._lease_seq:04d}"

    def _issue_lease(
        self,
        *,
        holder: str,
        ttl: float,
        generation: int,
        value: Any,
        request_id: str | None = None,
    ) -> LeaseGrant:
        now = self.clock.now()
        lease = Lease(
            lease_id=self._new_id("lease"),
            holder=holder,
            generation=generation,
            issued_at=now,
            deadline=now + ttl,
            state=LeaseState.ACTIVE,
        )
        self._leases[lease.lease_id] = lease
        self._emit(
            "lease_issued",
            {
                "lease_id": lease.lease_id,
                "holder": holder,
                "generation": generation,
                "issued_at": now,
                "deadline": lease.deadline,
                "ttl": ttl,
                "request_id": request_id,
            },
        )
        return LeaseGrant(lease=lease, value=value)

    # -- writes / publication -------------------------------------------

    def submit_write(self, value: Any) -> Publication:
        """Start a write round for ``value``.

        Raises :class:`PublicationInProgressError` if a previous round has not
        finished draining.
        """
        if self.active_publication() is not None:
            raise PublicationInProgressError(
                f"publication {self._current_publication.publication_id} "  # type: ignore[union-attr]
                "is still draining; wait for it to publish before the next write"
            )

        # Observe any deadlines that elapsed without an explicit pump.
        self._expire_due_leases()

        now = self.clock.now()
        drain_generation = self._generation
        target_generation = drain_generation + 1
        publication_id = self._new_id("pub")

        # Snapshot exactly the outstanding leases of the old generation.  New
        # old-generation leases can no longer be issued: request_lease parks.
        drain_ids = frozenset(
            lease.lease_id
            for lease in self._leases.values()
            if lease.generation == drain_generation
            and lease.state is LeaseState.ACTIVE
        )

        publication = Publication(
            publication_id=publication_id,
            target_generation=target_generation,
            value=value,
            started_at=now,
            drain_generation=drain_generation,
            lease_ids=drain_ids,
        )
        self.publications.append(publication)
        self._current_publication = publication
        self._drain_by_generation[drain_generation] = publication

        self._emit(
            "write_submitted",
            {
                "publication_id": publication_id,
                "drain_generation": drain_generation,
                "target_generation": target_generation,
                "value": value,
                "at": now,
                "drain_lease_ids": sorted(drain_ids),
            },
        )

        for lease_id in sorted(drain_ids):
            lease = self._leases[lease_id]
            notice = RevocationNotice(
                publication_id=publication_id,
                lease_id=lease.lease_id,
                holder=lease.holder,
                generation=drain_generation,
                sent_at=now,
                deadline=lease.deadline,
            )
            self._emit(
                "revocation_notice",
                {
                    "publication_id": publication_id,
                    "lease_id": lease.lease_id,
                    "holder": lease.holder,
                    "generation": drain_generation,
                    "deadline": lease.deadline,
                },
            )
            if self._notifier is not None:
                self._notifier.notify_revocation(notice)

        # No holders -> the drain condition is vacuously satisfied.
        self._evaluate_publication()
        return publication

    # -- acknowledgements -----------------------------------------------

    def acknowledge(
        self, lease_id: str, holder: str | None = None
    ) -> AckResult:
        """Record a holder's deactivation confirmation for ``lease_id``.

        Late and duplicate acks are never errors: they produce explicit
        :class:`AckResult` verdicts and timeline events.
        """
        now = self.clock.now()
        lease = self._leases.get(lease_id)
        if lease is None:
            self._emit(
                "ack_unknown",
                {"lease_id": lease_id, "holder": holder, "at": now},
            )
            return AckResult(
                lease_id=lease_id,
                holder=holder,
                outcome=AckOutcome.UNKNOWN_LEASE,
                at=now,
                detail="coordinator has no such lease",
            )

        publication = self._drain_by_generation.get(lease.generation)
        publication_id = (
            publication.publication_id if publication is not None else None
        )

        if lease.state is LeaseState.ACKED:
            self._emit(
                "ack_duplicate",
                {
                    "lease_id": lease_id,
                    "holder": holder or lease.holder,
                    "generation": lease.generation,
                    "publication_id": publication_id,
                    "at": now,
                },
            )
            return AckResult(
                lease_id=lease_id,
                holder=holder or lease.holder,
                outcome=AckOutcome.DUPLICATE,
                at=now,
                publication_id=publication_id,
                detail="lease was already acknowledged",
            )

        if lease.state is LeaseState.EXPIRED:
            self._emit(
                "ack_late_after_expiry",
                {
                    "lease_id": lease_id,
                    "holder": holder or lease.holder,
                    "generation": lease.generation,
                    "publication_id": publication_id,
                    "expired_at": lease.expired_at,
                    "acked_at_attempt": now,
                    "current_generation": self._generation,
                    "current_publication": (
                        self.active_publication().publication_id
                        if self.active_publication() is not None
                        else None
                    ),
                    "at": now,
                },
            )
            return AckResult(
                lease_id=lease_id,
                holder=holder or lease.holder,
                outcome=AckOutcome.LATE_AFTER_EXPIRY,
                at=now,
                publication_id=publication_id,
                detail=(
                    f"lease reached deadline at {lease.expired_at:g}; "
                    "publication already proceeded"
                ),
            )

        # Active lease: this acknowledgement is only meaningful if the lease
        # belongs to a drain snapshot that is still open.
        if (
            publication is None
            or not publication.is_draining
            or lease_id not in publication.lease_ids
        ):
            self._emit(
                "ack_stale_generation",
                {
                    "lease_id": lease_id,
                    "holder": holder or lease.holder,
                    "generation": lease.generation,
                    "publication_id": publication_id,
                    "current_generation": self._generation,
                    "at": now,
                },
            )
            return AckResult(
                lease_id=lease_id,
                holder=holder or lease.holder,
                outcome=AckOutcome.STALE_GENERATION,
                at=now,
                publication_id=publication_id,
                detail="no open drain tracks this lease generation",
            )

        lease.state = LeaseState.ACKED
        lease.acked_at = now
        publication.acked_lease_ids.add(lease_id)
        self._emit(
            "ack_recorded",
            {
                "lease_id": lease_id,
                "holder": lease.holder,
                "generation": lease.generation,
                "publication_id": publication.publication_id,
                "acked_at": now,
                "remaining": sorted(publication.outstanding_lease_ids()),
            },
        )
        # Expire any deadlines that have just become due, then try to publish.
        self._expire_due_leases()
        self._evaluate_publication()
        return AckResult(
            lease_id=lease_id,
            holder=lease.holder,
            outcome=AckOutcome.RECORDED,
            at=now,
            publication_id=publication.publication_id,
        )

    # -- clock pump ------------------------------------------------------

    def advance(self, seconds: float) -> Publication | None:
        """Advance the clock and process deadlines/drain completion."""
        self.clock.advance(seconds)
        return self.pump()

    def pump(self) -> Publication | None:
        """Process due lease expirations and evaluate the active drain."""
        self._expire_due_leases()
        self._evaluate_publication()
        return self.active_publication()

    def _expire_due_leases(self) -> None:
        now = self.clock.now()
        for lease in self._leases.values():
            if lease.state is not LeaseState.ACTIVE:
                continue
            if now < lease.deadline:
                continue
            lease.state = LeaseState.EXPIRED
            # The contractual expiry instant is the deadline, even if the
            # coordinator observes it slightly later.
            lease.expired_at = lease.deadline
            publication = self._drain_by_generation.get(lease.generation)
            tracked = (
                publication is not None
                and publication.is_draining
                and lease.lease_id in publication.lease_ids
            )
            if tracked:
                publication.expired_lease_ids.add(lease.lease_id)  # type: ignore[union-attr]
            self._emit(
                "lease_expired",
                {
                    "lease_id": lease.lease_id,
                    "holder": lease.holder,
                    "generation": lease.generation,
                    "deadline": lease.deadline,
                    "observed_at": now,
                    "publication_id": (
                        publication.publication_id if publication else None
                    ),
                    "tracked_by_drain": tracked,
                },
            )

    # -- publication transition ----------------------------------------

    def _evaluate_publication(self) -> None:
        publication = self.active_publication()
        if publication is None:
            return

        outstanding = publication.outstanding_lease_ids()
        if outstanding:
            return  # still waiting for acks or deadlines

        if not publication.lease_ids:
            reason = "no_holders"
        elif publication.lease_ids <= publication.acked_lease_ids:
            reason = "all_acked"
        elif publication.lease_ids <= publication.expired_lease_ids:
            reason = "all_expired"
        else:
            reason = "mixed_ack_and_expiry"

        now = self.clock.now()
        publication.status = PublicationState.PUBLISHED
        publication.published_at = now
        publication.publish_reason = reason

        self._generation = publication.target_generation
        self._value = publication.value
        self._values_by_generation[publication.target_generation] = (
            publication.value
        )

        self._emit(
            "publication_published",
            {
                "publication_id": publication.publication_id,
                "generation": publication.target_generation,
                "value": publication.value,
                "published_at": now,
                "reason": reason,
                "acked": sorted(publication.acked_lease_ids),
                "expired": sorted(publication.expired_lease_ids),
                "waiting_requests": [w.request_id for w in publication.waiters],
            },
        )

        # Parked lease requests now get the *new* generation.
        for wait in publication.waiters:
            grant = self._issue_lease(
                holder=wait.holder,
                ttl=wait.ttl,
                generation=self._generation,
                value=self._value,
                request_id=wait.request_id,
            )
            wait.resolve(grant)
            self._emit(
                "waiter_fulfilled",
                {
                    "request_id": wait.request_id,
                    "holder": wait.holder,
                    "lease_id": grant.lease_id,
                    "generation": self._generation,
                    "deadline": grant.deadline,
                    "publication_id": publication.publication_id,
                },
            )

    # -- transport integration ------------------------------------------

    def drain_transport(self, transport: Any) -> list[tuple[Any, AckResult]]:
        """Process all envelopes currently at the coordinator mailbox.

        Only ``ack`` envelopes are understood; they are routed through
        :meth:`acknowledge` so late/duplicate handling stays in one place.
        Returns ``(envelope, AckResult)`` pairs.
        """
        processed: list[tuple[Any, AckResult]] = []
        for envelope in transport.poll_coordinator():
            if envelope.kind == "ack":
                data = envelope.data
                result = self.acknowledge(
                    lease_id=data["lease_id"],
                    holder=envelope.sender,
                )
                processed.append((envelope, result))
            else:
                self._emit(
                    "unexpected_envelope",
                    {
                        "envelope_id": envelope.envelope_id,
                        "kind": envelope.kind,
                        "sender": envelope.sender,
                    },
                )
        return processed
