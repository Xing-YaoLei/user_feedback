"""Deterministic in-process transport adapter.

This is the "adapter" from the task: it lets the scenario control exactly when
messages are delivered and lets a node *disconnect*.  While a node's link is
down:

* messages addressed to it are held in ``undelivered``;
* messages it tries to send are held in its ``outbox``;
* ``connect`` flushes both queues in a deterministic order
  (incoming mail first, then the node's outgoing mail).

Nothing here uses threads or real sockets, so every run is reproducible under
the virtual clock.
"""

from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass, field
from typing import Any

from .clock import Clock, VirtualClock
from .model import RevocationNotice

COORDINATOR = "__coordinator__"


@dataclass(slots=True)
class Envelope:
    """A single addressed message carried by :class:`InMemoryTransport`."""

    envelope_id: str
    kind: str  # "revocation" | "ack"
    sender: str
    recipient: str
    created_at: float
    data: dict[str, Any] = field(default_factory=dict)


class InMemoryTransport:
    """Mailbox network with per-node link state and an auditable trace."""

    def __init__(self, clock: Clock | None = None) -> None:
        self.clock: Clock = clock or VirtualClock()
        self.links: dict[str, bool] = {}
        self.inboxes: dict[str, list[Envelope]] = defaultdict(list)
        self.undelivered: dict[str, list[Envelope]] = defaultdict(list)
        self.outboxes: dict[str, list[Envelope]] = defaultdict(list)
        self.trace: list[Envelope] = []
        self._seq = 0

    # -- link management -------------------------------------------------

    def register(self, node_id: str, *, connected: bool = True) -> None:
        """Register a node with an initial link state (up by default)."""
        self.links[node_id] = connected

    def connect(self, node_id: str) -> list[Envelope]:
        """Bring a node's link up and flush its queued mail.

        Returns the envelopes flushed in this call (incoming then outgoing).
        """
        self.links[node_id] = True
        flushed: list[Envelope] = []
        incoming = self.undelivered.pop(node_id, [])
        if incoming:
            self.inboxes[node_id].extend(incoming)
            flushed.extend(incoming)
        outgoing = self.outboxes.pop(node_id, [])
        if outgoing:
            self.inboxes[COORDINATOR].extend(outgoing)
            flushed.extend(outgoing)
        return flushed

    def disconnect(self, node_id: str) -> None:
        """Mark a node's link down; existing inbox mail stays readable locally."""
        self.links[node_id] = False

    def is_connected(self, node_id: str) -> bool:
        return self.links.get(node_id, True)

    # -- addressing ------------------------------------------------------

    def _next_id(self, prefix: str) -> str:
        self._seq += 1
        return f"{prefix}-{self._seq:04d}"

    def _record(self, envelope: Envelope) -> Envelope:
        self.trace.append(envelope)
        return envelope

    def deliver_to_node(self, notice: RevocationNotice) -> Envelope:
        """Carry a coordinator revocation notice to a holder node."""
        envelope = Envelope(
            envelope_id=self._next_id("env"),
            kind="revocation",
            sender=COORDINATOR,
            recipient=notice.holder,
            created_at=self.clock.now(),
            data={
                "publication_id": notice.publication_id,
                "lease_id": notice.lease_id,
                "holder": notice.holder,
                "generation": notice.generation,
                "sent_at": notice.sent_at,
                "deadline": notice.deadline,
            },
        )
        self._record(envelope)
        if self.is_connected(notice.holder):
            self.inboxes[notice.holder].append(envelope)
        else:
            self.undelivered[notice.holder].append(envelope)
        return envelope

    def send_ack(
        self,
        *,
        lease_id: str,
        holder: str,
        generation: int,
    ) -> Envelope:
        """Carry a holder acknowledgement toward the coordinator.

        If the holder's link is down the envelope is parked in its outbox and
        will be delivered when :meth:`connect` is called.
        """
        envelope = Envelope(
            envelope_id=self._next_id("env"),
            kind="ack",
            sender=holder,
            recipient=COORDINATOR,
            created_at=self.clock.now(),
            data={
                "lease_id": lease_id,
                "holder": holder,
                "generation": generation,
                "sent_at": self.clock.now(),
            },
        )
        self._record(envelope)
        if self.is_connected(holder):
            self.inboxes[COORDINATOR].append(envelope)
        else:
            self.outboxes[holder].append(envelope)
        return envelope

    # The coordinator's notifier hook: it only needs this one method.
    def notify_revocation(self, notice: RevocationNotice) -> Envelope:
        return self.deliver_to_node(notice)

    # -- mailbox polling -------------------------------------------------

    def poll_node(self, node_id: str) -> list[Envelope]:
        """Drain and return all envelopes currently in a node's inbox."""
        messages = self.inboxes[node_id]
        drained = list(messages)
        messages.clear()
        return drained

    def poll_coordinator(self) -> list[Envelope]:
        """Drain and return all envelopes waiting at the coordinator inbox."""
        messages = self.inboxes[COORDINATOR]
        drained = list(messages)
        messages.clear()
        return drained

    def pending_outbox(self, node_id: str) -> list[Envelope]:
        return list(self.outboxes.get(node_id, []))

    def pending_undelivered(self, node_id: str) -> list[Envelope]:
        return list(self.undelivered.get(node_id, []))
