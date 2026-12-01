"""The canonical two-round scenario from the task statement.

Timeline (virtual seconds, lease TTL = 10s)::

    t=0   alice & bob hold gen-0 leases (deadline 10), read "v0" from cache
    t=1   write round 1 ("v1") starts: old-gen leases stop, revoke notices
          go out; carol's new lease request parks until publication resolves
    t=2   alice actively confirms deactivation of her gen-0 lease
    t=3   bob disconnects; his revocation is processed locally but his ack
          is parked in the transport outbox
    t=9   round 1 still draining (bob's deadline is t=10)
    t=10  bob's lease reaches its deadline -> round 1 publishes at t=10;
          carol's parked request is fulfilled with a gen-1 lease
    t=11  alice reacquires and reads "v1" from cache
    t=14  write round 2 ("v2") starts: carol & alice hold gen-1 leases;
          dave's request parks
    t=15  bob reconnects; his *old gen-0* ack arrives late, during round 2;
          the coordinator records it as late and leaves round 2 untouched
    t=16  carol actively confirms her gen-1 lease
    t=17  alice disconnects and her gen-1 ack is parked
    t=20  round 2 still draining (alice's deadline is t=21)
    t=21  alice's lease expires -> round 2 publishes at t=21; dave gets gen 2
    t=22  alice reconnects (her gen-1 ack is now late too); everyone
          reacquires gen-2 leases and reads "v2"

The function only orchestrates the public interfaces and returns a
:class:`ScenarioReport`; the unittest suite asserts on it and the CLI renders
it.  No real time or threads are involved.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from .clock import VirtualClock
from .coordinator import Coordinator, Publication
from .model import AckResult, LeaseGrant
from .reader import CACHE_MISS, ReadNode
from .transport import COORDINATOR, InMemoryTransport

ROLE_ALICE = "alice"
ROLE_BOB = "bob"
ROLE_CAROL = "carol"
ROLE_DAVE = "dave"


@dataclass(slots=True)
class Checkpoint:
    time: float
    label: str
    observations: dict[str, Any] = field(default_factory=dict)


@dataclass(slots=True)
class ScenarioReport:
    clock: VirtualClock
    coordinator: Coordinator
    transport: InMemoryTransport
    nodes: dict[str, ReadNode]
    round1: Publication
    round2: Publication
    checkpoints: list[Checkpoint]
    ack_results: list[AckResult]

    def checkpoint(self, label: str) -> Checkpoint:
        for cp in self.checkpoints:
            if cp.label == label:
                return cp
        raise KeyError(f"no checkpoint labelled {label!r}")

    def publish_times(self) -> dict[str, float | None]:
        return {
            "round1": self.round1.published_at,
            "round2": self.round2.published_at,
        }

    def to_dict(self) -> dict[str, Any]:
        return {
            "publish_times": self.publish_times(),
            "final_generation": self.coordinator.generation,
            "final_value": self.coordinator.value,
            "checkpoints": [
                {"time": cp.time, "label": cp.label, **cp.observations}
                for cp in self.checkpoints
            ],
            "ack_results": [
                {
                    "at": r.at,
                    "lease_id": r.lease_id,
                    "holder": r.holder,
                    "outcome": r.outcome.value,
                    "publication_id": r.publication_id,
                    "accepted": r.accepted,
                    "detail": r.detail,
                }
                for r in self.ack_results
            ],
            "events": [
                {"at": e.at, "kind": e.kind, "detail": e.detail}
                for e in self.coordinator.events
            ],
        }


def run_two_round_scenario(ttl: float = 10.0) -> ScenarioReport:
    clock = VirtualClock(0.0)
    transport = InMemoryTransport(clock)
    coordinator = Coordinator(
        clock=clock,
        initial_value="v0",
        initial_generation=0,
        notifier=transport,
    )

    nodes: dict[str, ReadNode] = {}
    for node_id in (ROLE_ALICE, ROLE_BOB, ROLE_CAROL, ROLE_DAVE):
        transport.register(node_id, connected=True)
        nodes[node_id] = ReadNode(node_id, coordinator, transport, clock)

    alice = nodes[ROLE_ALICE]
    bob = nodes[ROLE_BOB]
    carol = nodes[ROLE_CAROL]
    dave = nodes[ROLE_DAVE]

    checkpoints: list[Checkpoint] = []
    ack_results: list[AckResult] = []

    def checkpoint(label: str, **observations: Any) -> None:
        checkpoints.append(
            Checkpoint(time=clock.now(), label=label, observations=observations)
        )

    def drain_acks() -> None:
        for _envelope, result in coordinator.drain_transport(transport):
            ack_results.append(result)

    def cached(node: ReadNode) -> Any:
        """Observation-friendly cache read: sentinel -> "CACHE_MISS"."""
        value = node.cached_read()
        return "CACHE_MISS" if value is CACHE_MISS else value

    # -- t=0: initial generation leases and cache reads ------------------
    alice_grant = alice.acquire(ttl=ttl)
    bob_grant = bob.acquire(ttl=ttl)
    assert isinstance(alice_grant, LeaseGrant) and isinstance(bob_grant, LeaseGrant)
    alice_lease_0 = alice_grant.lease.lease_id
    bob_lease_0 = bob_grant.lease.lease_id
    checkpoint(
        "00_initial_leases",
        coordinator_generation=coordinator.generation,
        coordinator_value=coordinator.value,
        alice_read=alice.cached_read(),
        bob_read=bob.cached_read(),
        alice_lease=alice_lease_0,
        bob_lease=bob_lease_0,
        alice_deadline=alice.cache.deadline if alice.cache else None,
        bob_deadline=bob.cache.deadline if bob.cache else None,
        lease_count=len(coordinator.leases),
    )

    # -- t=1: first write; new lease requests park ----------------------
    coordinator.advance(1.0)
    round1 = coordinator.submit_write("v1")
    carol_request = carol.acquire(ttl=ttl)
    revocation_count_r1 = sum(
        1 for envelope in transport.trace if envelope.kind == "revocation"
    )
    checkpoint(
        "01_round1_write_started",
        time_note="t=1",
        round1_status=round1.status.value,
        round1_target_generation=round1.target_generation,
        coordinator_generation=coordinator.generation,
        coordinator_value=coordinator.value,
        drain_lease_ids=sorted(round1.lease_ids),
        carol_pending=carol.pending is not None and not carol.pending.ready,
        carol_request_id=(
            carol_request.request_id if hasattr(carol_request, "request_id") else None
        ),
        revocation_envelopes=revocation_count_r1,
    )

    # -- t=2: alice actively confirms ------------------------------------
    coordinator.advance(1.0)
    alice_notices = alice.poll()
    alice.confirm_deactivation()
    drain_acks()
    checkpoint(
        "02_alice_confirmed",
        alice_notices=len(alice_notices),
        alice_cache_after_revoke=cached(alice),
        alice_cache_revoked=alice.cache_revoked,
        round1_published=round1.published_at is not None,
        round1_outstanding=sorted(round1.outstanding_lease_ids()),
        alice_ack_outcome=next(
            (r.outcome.value for r in ack_results if r.lease_id == alice_lease_0),
            None,
        ),
    )

    # -- t=3: bob disconnects; his ack stays in the outbox ---------------
    coordinator.advance(1.0)
    transport.disconnect(ROLE_BOB)
    bob_notices = bob.poll()
    bob_envelope = bob.confirm_deactivation()
    drain_acks()  # coordinator mailbox must be empty of bob's ack
    checkpoint(
        "03_bob_disconnected_ack_queued",
        bob_connected=transport.is_connected(ROLE_BOB),
        bob_notices_processed=len(bob_notices),
        bob_cache_after_revoke=cached(bob),
        bob_cache_revoked=bob.cache_revoked,
        bob_ack_envelope=bob_envelope.envelope_id,
        bob_outbox_size=len(transport.pending_outbox(ROLE_BOB)),
        coordinator_inbox_size=len(
            transport.inboxes.get(COORDINATOR, [])
        ),  # drain_acks() already processed connected mail
        round1_published=round1.published_at is not None,
        bob_lease_state=coordinator.get_lease(bob_lease_0).state.value,
    )

    # -- t=9: deadline not yet reached -----------------------------------
    coordinator.advance(6.0)
    checkpoint(
        "09_before_bob_deadline",
        clock=clock.now(),
        round1_published=round1.published_at is not None,
        round1_published_at=round1.published_at,
        coordinator_generation=coordinator.generation,
        coordinator_value=coordinator.value,
        bob_lease_state=coordinator.get_lease(bob_lease_0).state.value,
        bob_deadline=coordinator.get_lease(bob_lease_0).deadline,
        carol_pending_ready=carol.pending.ready if carol.pending else None,
    )

    # -- t=10: bob deadline expires -> round 1 publishes ------------------
    coordinator.advance(1.0)
    carol.complete_pending()
    checkpoint(
        "10_round1_published",
        clock=clock.now(),
        round1_published=round1.published_at is not None,
        round1_published_at=round1.published_at,
        round1_reason=round1.publish_reason,
        coordinator_generation=coordinator.generation,
        coordinator_value=coordinator.value,
        carol_read=carol.cached_read(),
        carol_generation=carol.cache.generation if carol.cache else None,
        carol_deadline=carol.cache.deadline if carol.cache else None,
        bob_lease_state=coordinator.get_lease(bob_lease_0).state.value,
    )

    # -- t=11: alice reacquires the new generation -----------------------
    coordinator.advance(1.0)
    alice_gen1 = alice.acquire(ttl=ttl)
    alice_lease_1 = alice_gen1.lease.lease_id if isinstance(alice_gen1, LeaseGrant) else None
    checkpoint(
        "11_alice_reads_v1",
        clock=clock.now(),
        alice_read=alice.cached_read(),
        alice_generation=alice.cache.generation if alice.cache else None,
        alice_deadline=alice.cache.deadline if alice.cache else None,
        alice_lease=alice_lease_1,
    )

    # -- t=14: second write starts; dave parks; caches still hold v1 ----
    coordinator.advance(3.0)
    round2 = coordinator.submit_write("v2")
    dave_request = dave.acquire(ttl=ttl)
    carol_lease_1 = carol.cache.lease_id if carol.cache else None
    checkpoint(
        "14_round2_write_started",
        clock=clock.now(),
        round2_status=round2.status.value,
        round2_target_generation=round2.target_generation,
        coordinator_generation=coordinator.generation,
        coordinator_value=coordinator.value,
        drain_lease_ids=sorted(round2.lease_ids),
        carol_lease=carol_lease_1,
        alice_lease=alice_lease_1,
        carol_cache_read_before_notice=carol.cached_read(),
        alice_cache_read_before_notice=alice.cached_read(),
        dave_pending=dave.pending is not None and not dave.pending.ready,
        dave_request_id=(
            dave_request.request_id if hasattr(dave_request, "request_id") else None
        ),
    )

    # -- t=15: bob reconnects; the gen-0 ack arrives late, during round 2 --
    coordinator.advance(1.0)
    flushed_bob = transport.connect(ROLE_BOB)
    drain_acks()
    late_bob = next((r for r in ack_results if r.lease_id == bob_lease_0), None)
    checkpoint(
        "15_late_gen0_ack_during_round2",
        clock=clock.now(),
        bob_connected=transport.is_connected(ROLE_BOB),
        bob_flushed_envelopes=[e.envelope_id for e in flushed_bob],
        late_bob_outcome=late_bob.outcome.value if late_bob else None,
        late_bob_accepted=late_bob.accepted if late_bob else None,
        late_bob_at=late_bob.at if late_bob else None,
        late_bob_detail=late_bob.detail if late_bob else None,
        round2_published=round2.published_at is not None,
        round2_outstanding=sorted(round2.outstanding_lease_ids()),
        coordinator_generation=coordinator.generation,
        coordinator_value=coordinator.value,
    )

    # -- t=16: carol actively confirms her gen-1 lease ------------------
    coordinator.advance(1.0)
    carol_notices = carol.poll()
    carol.confirm_deactivation()
    drain_acks()
    late_carol = next((r for r in ack_results if r.lease_id == carol_lease_1), None)
    checkpoint(
        "16_carol_confirmed",
        clock=clock.now(),
        carol_notices=len(carol_notices),
        carol_cache_after_revoke=cached(carol),
        carol_cache_revoked=carol.cache_revoked,
        carol_ack_outcome=late_carol.outcome.value if late_carol else None,
        round2_published=round2.published_at is not None,
        round2_outstanding=sorted(round2.outstanding_lease_ids()),
    )

    # -- t=17: alice disconnects; her gen-1 ack is parked ----------------
    coordinator.advance(1.0)
    transport.disconnect(ROLE_ALICE)
    alice_notices = alice.poll()
    alice_envelope = alice.confirm_deactivation()
    drain_acks()
    checkpoint(
        "17_alice_disconnected_ack_queued",
        clock=clock.now(),
        alice_connected=transport.is_connected(ROLE_ALICE),
        alice_notices_processed=len(alice_notices),
        alice_cache_after_revoke=cached(alice),
        alice_cache_revoked=alice.cache_revoked,
        alice_ack_envelope=alice_envelope.envelope_id,
        alice_outbox_size=len(transport.pending_outbox(ROLE_ALICE)),
        round2_published=round2.published_at is not None,
        round2_outstanding=sorted(round2.outstanding_lease_ids()),
    )

    # -- t=20: alice deadline (21) still pending -------------------------
    coordinator.advance(3.0)
    checkpoint(
        "20_before_alice_deadline",
        clock=clock.now(),
        round2_published=round2.published_at is not None,
        round2_published_at=round2.published_at,
        coordinator_generation=coordinator.generation,
        coordinator_value=coordinator.value,
        alice_lease_state=coordinator.get_lease(alice_lease_1).state.value,
        alice_deadline=coordinator.get_lease(alice_lease_1).deadline,
        dave_pending_ready=dave.pending.ready if dave.pending else None,
    )

    # -- t=21: alice deadline expires -> round 2 publishes ---------------
    coordinator.advance(1.0)
    dave.complete_pending()
    dave_lease_2 = dave.cache.lease_id if dave.cache else None
    checkpoint(
        "21_round2_published",
        clock=clock.now(),
        round2_published=round2.published_at is not None,
        round2_published_at=round2.published_at,
        round2_reason=round2.publish_reason,
        coordinator_generation=coordinator.generation,
        coordinator_value=coordinator.value,
        dave_read=dave.cached_read(),
        dave_generation=dave.cache.generation if dave.cache else None,
        dave_deadline=dave.cache.deadline if dave.cache else None,
        dave_lease=dave_lease_2,
        alice_lease_state=coordinator.get_lease(alice_lease_1).state.value,
    )

    # -- t=22: flush alice's late gen-1 ack; everyone on gen 2 -----------
    coordinator.advance(1.0)
    flushed_alice = transport.connect(ROLE_ALICE)
    drain_acks()
    late_alice = next((r for r in ack_results if r.lease_id == alice_lease_1), None)

    bob_gen2 = bob.acquire(ttl=ttl)
    alice_gen2 = alice.acquire(ttl=ttl)
    carol_gen2 = carol.acquire(ttl=ttl)
    checkpoint(
        "22_final_all_on_gen2",
        clock=clock.now(),
        alice_flushed_envelopes=[e.envelope_id for e in flushed_alice],
        late_alice_gen1_outcome=late_alice.outcome.value if late_alice else None,
        late_alice_gen1_at=late_alice.at if late_alice else None,
        bob_read=bob.cached_read(),
        alice_read=alice.cached_read(),
        carol_read=carol.cached_read(),
        dave_read=dave.cached_read(),
        bob_generation=bob.cache.generation if bob.cache else None,
        alice_generation=alice.cache.generation if alice.cache else None,
        carol_generation=carol.cache.generation if carol.cache else None,
        dave_generation=dave.cache.generation if dave.cache else None,
        all_grants_gen2=all(
            isinstance(g, LeaseGrant) and g.generation == 2
            for g in (bob_gen2, alice_gen2, carol_gen2)
        ),
        coordinator_generation=coordinator.generation,
        coordinator_value=coordinator.value,
        ack_result_outcomes=[r.outcome.value for r in ack_results],
    )

    return ScenarioReport(
        clock=clock,
        coordinator=coordinator,
        transport=transport,
        nodes=nodes,
        round1=round1,
        round2=round2,
        checkpoints=checkpoints,
        ack_results=ack_results,
    )


def render_timeline(report: ScenarioReport) -> str:
    """Render a human-readable transcript of the scenario run."""
    lines: list[str] = []
    lines.append("=" * 78)
    lines.append("LEASE GENERATION DRAIN SCENARIO — two write rounds")
    lines.append("=" * 78)
    for cp in report.checkpoints:
        lines.append("")
        lines.append(f"[t={cp.time:>5.1f}] {cp.label}")
        for key, value in cp.observations.items():
            if isinstance(value, (list, dict)):
                rendered = repr(value)
            else:
                rendered = str(value)
            lines.append(f"    - {key}: {rendered}")
    lines.append("")
    lines.append("-" * 78)
    lines.append("Coordinator event timeline")
    lines.append("-" * 78)
    for event in report.coordinator.events:
        lines.append(str(event))
    lines.append("")
    lines.append(
        f"Publish times: round1 at {report.round1.published_at:g}s "
        f"({report.round1.publish_reason}); "
        f"round2 at {report.round2.published_at:g}s "
        f"({report.round2.publish_reason})"
    )
    lines.append(
        f"Final state: generation {report.coordinator.generation} "
        f"value {report.coordinator.value!r}"
    )
    return "\n".join(lines)
