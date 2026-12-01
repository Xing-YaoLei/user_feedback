"""Reader side: a cache-backed node that reads under a generation lease.

The node serves read requests from its local cache as long as the cached
generation lease is still active, within its deadline, and has not been
revoked.  When the coordinator revokes the lease (a write is draining the old
generation), the node marks the cache entry unusable and actively confirms
deactivation.  Lease acquisition is the only coordinator interaction on the
read path; everything else is a local cache hit.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from .clock import Clock
from .coordinator import Coordinator
from .model import (
    DeactivationAck,
    LeaseGrant,
    LeaseWait,
    ReadOutcome,
    RevocationNotice,
)
from .transport import InMemoryTransport

CACHE_MISS: Any = object()


@dataclass(slots=True)
class CachedEntry:
    """The local cached value bound to the lease that authorized it."""

    lease_id: str
    holder: str
    generation: int
    value: Any
    issued_at: float
    deadline: float
    revoked: bool = False

    def usable(self, now: float) -> bool:
        return not self.revoked and now < self.deadline


class ReadNode:
    """A node that handles reads from cache under a current-generation lease."""

    def __init__(
        self,
        node_id: str,
        coordinator: Coordinator,
        transport: InMemoryTransport | None = None,
        clock: Clock | None = None,
    ) -> None:
        self.node_id = node_id
        self.coordinator = coordinator
        self.transport = transport
        # Default to the coordinator's clock so direct (transport-less) use
        # stays consistent with the coordinated timeline.
        self.clock: Clock = clock or coordinator.clock
        self.cache: CachedEntry | None = None
        self.pending: LeaseWait | None = None
        self.notices: list[RevocationNotice] = []
        self.acks: list[DeactivationAck] = []
        self.cache_hits = 0
        self.acquire_calls = 0

    # -- lease / cache management ---------------------------------------

    def acquire(self, ttl: float = 10.0) -> LeaseGrant | LeaseWait:
        """Acquire (or park for) a lease, installing the granted value in cache."""
        self.acquire_calls += 1
        result = self.coordinator.request_lease(self.node_id, ttl=ttl)
        if isinstance(result, LeaseGrant):
            self._install(result)
            self.pending = None
        else:
            self.pending = result
        return result

    def complete_pending(self) -> LeaseGrant | None:
        """Install a resolved parked request, if publication has finished."""
        if self.pending is not None and self.pending.ready:
            grant = self.pending.result()
            self._install(grant)
            self.pending = None
            return grant
        return None

    def _install(self, grant: LeaseGrant) -> None:
        lease = grant.lease
        self.cache = CachedEntry(
            lease_id=lease.lease_id,
            holder=lease.holder,
            generation=lease.generation,
            value=grant.value,
            issued_at=lease.issued_at,
            deadline=lease.deadline,
            revoked=False,
        )

    # -- read path -------------------------------------------------------

    def cached_read(self) -> Any:
        """Return the cached value when its lease is usable, else ``CACHE_MISS``."""
        entry = self.cache
        if entry is not None and entry.usable(self.clock.now()):
            self.cache_hits += 1
            return entry.value
        return CACHE_MISS

    def read(self) -> ReadOutcome:
        """Cache-first read with automatic (re)acquisition on miss.

        Returns a :class:`ReadOutcome`; ``status == "waiting"`` means a lease
        request is parked on an in-flight publication and the caller should
        drive the clock/protocol forward and call :meth:`read` again.
        """
        entry = self.cache
        if entry is not None and entry.usable(self.clock.now()):
            self.cache_hits += 1
            return ReadOutcome(
                status="cache_hit",
                value=entry.value,
                generation=entry.generation,
                lease_id=entry.lease_id,
                source="local_cache",
            )

        if self.pending is not None:
            if self.pending.ready:
                self.complete_pending()
                entry = self.cache
                if entry is not None and entry.usable(self.clock.now()):
                    self.cache_hits += 1
                    return ReadOutcome(
                        status="cache_hit",
                        value=entry.value,
                        generation=entry.generation,
                        lease_id=entry.lease_id,
                        source="local_cache",
                    )
            else:
                return ReadOutcome(status="waiting", source="lease_wait")

        result = self.acquire()
        if isinstance(result, LeaseGrant):
            entry = self.cache
            assert entry is not None
            return ReadOutcome(
                status="fresh_grant",
                value=entry.value,
                generation=entry.generation,
                lease_id=entry.lease_id,
                source="coordinator_lease",
            )
        return ReadOutcome(status="waiting", source="lease_wait")

    # -- revocation / confirmation -------------------------------------

    def poll(self) -> list[RevocationNotice]:
        """Process all pending transport envelopes; revoke matching cache entries."""
        if self.transport is None:
            return []
        notices: list[RevocationNotice] = []
        for envelope in self.transport.poll_node(self.node_id):
            if envelope.kind != "revocation":
                continue
            data = envelope.data
            notice = RevocationNotice(
                publication_id=data["publication_id"],
                lease_id=data["lease_id"],
                holder=data["holder"],
                generation=data["generation"],
                sent_at=data["sent_at"],
                deadline=data["deadline"],
            )
            self.notices.append(notice)
            notices.append(notice)
            if self.cache is not None and self.cache.lease_id == notice.lease_id:
                self.cache.revoked = True
        return notices

    def confirm_deactivation(self) -> Any:
        """Confirm that this node stopped serving its current cached lease.

        With a transport the ack is an envelope (possibly parked in the
        node's outbox while disconnected); without one it is delivered to
        the coordinator directly.
        """
        if self.cache is None:
            raise RuntimeError(
                f"node {self.node_id!r} has no cached lease to confirm"
            )
        ack = DeactivationAck(
            lease_id=self.cache.lease_id,
            holder=self.node_id,
            generation=self.cache.generation,
            sent_at=self.clock.now(),
        )
        self.acks.append(ack)
        # Confirming deactivation means this node must no longer serve the
        # revoked entry from its cache.
        self.cache.revoked = True
        if self.transport is not None:
            return self.transport.send_ack(
                lease_id=ack.lease_id,
                holder=ack.holder,
                generation=ack.generation,
            )
        return self.coordinator.acknowledge(
            ack.lease_id, holder=self.node_id
        )

    @property
    def cache_revoked(self) -> bool:
        return self.cache is not None and self.cache.revoked
