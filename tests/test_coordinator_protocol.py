"""Unit tests for the coordinator state machine, reader cache and transport.

The headline two-round narrative lives in ``test_two_round_scenario.py``; this
module covers each protocol branch in isolation with a controllable clock.
"""

from __future__ import annotations

import pathlib
import sys
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from leasecoord import (  # noqa: E402
    AckOutcome,
    CACHE_MISS,
    Coordinator,
    InMemoryTransport,
    LeaseGrant,
    LeaseState,
    LeaseWait,
    PublicationInProgressError,
    ReadNode,
    VirtualClock,
)


class LeaseIssuanceTests(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = VirtualClock(0.0)
        self.coord = Coordinator(clock=self.clock, initial_value="seed")

    def test_initial_generation_is_published_and_readable(self) -> None:
        self.assertEqual(self.coord.generation, 0)
        self.assertEqual(self.coord.value, "seed")
        self.assertEqual(self.coord.read_generation(0), "seed")
        with self.assertRaises(KeyError):
            self.coord.read_generation(3)

    def test_grant_binds_holder_generation_and_deadline(self) -> None:
        grant = self.coord.request_lease("node-1", ttl=5)
        self.assertIsInstance(grant, LeaseGrant)
        self.assertEqual(grant.holder, "node-1")
        self.assertEqual(grant.generation, 0)
        self.assertEqual(grant.value, "seed")
        self.assertEqual(grant.lease.issued_at, 0.0)
        self.assertEqual(grant.deadline, 5.0)
        self.assertTrue(grant.is_usable(0.0))
        self.assertTrue(grant.is_usable(4.999))
        # Reaching the deadline closes the lease (boundary is inclusive).
        self.assertFalse(grant.is_usable(5.0))
        lease = self.coord.get_lease(grant.lease_id)
        self.assertIs(lease.state, LeaseState.ACTIVE)

    def test_invalid_arguments_rejected(self) -> None:
        with self.assertRaises(ValueError):
            self.coord.request_lease("node", ttl=0)
        with self.assertRaises(ValueError):
            self.coord.request_lease("node", ttl=-1)
        with self.assertRaises(ValueError):
            self.coord.request_lease("", ttl=10)


class DrainVariantTests(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = VirtualClock(0.0)
        self.coord = Coordinator(clock=self.clock, initial_value="v0")

    def test_empty_holder_set_publishes_immediately(self) -> None:
        self.clock.advance(7)
        pub = self.coord.submit_write("v1")
        self.assertEqual(pub.status.value, "published")
        self.assertEqual(pub.published_at, 7.0)
        self.assertEqual(pub.publish_reason, "no_holders")
        self.assertEqual(self.coord.generation, 1)
        self.assertEqual(self.coord.value, "v1")
        published = self.coord.events_of("publication_published")
        self.assertEqual(len(published), 1)
        self.assertEqual(published[0].detail["reason"], "no_holders")

    def test_all_holders_ack_publishes_at_ack_time(self) -> None:
        g1 = self.coord.request_lease("h1", ttl=10)
        g2 = self.coord.request_lease("h2", ttl=10)
        pub = self.coord.submit_write("v1")
        self.assertEqual(pub.published_at, None)

        self.clock.advance(2)
        r1 = self.coord.acknowledge(g1.lease_id, holder="h1")
        self.assertTrue(r1.accepted)
        self.assertEqual(r1.outcome, AckOutcome.RECORDED)
        self.assertIsNone(pub.published_at, "one holder still outstanding")

        r2 = self.coord.acknowledge(g2.lease_id, holder="h2")
        self.assertTrue(r2.accepted)
        self.assertEqual(pub.published_at, 2.0)
        self.assertEqual(pub.publish_reason, "all_acked")
        self.assertEqual(self.coord.generation, 1)

        # A fresh request after publication gets the new generation and a
        # full TTL measured from publication time.
        g3 = self.coord.request_lease("h3", ttl=10)
        self.assertEqual(g3.generation, 1)
        self.assertEqual(g3.deadline, 12.0)

        # No expiry events were needed.
        self.assertEqual(self.coord.events_of("lease_expired"), [])

    def test_non_acknowledging_holder_publishes_at_deadline(self) -> None:
        g1 = self.coord.request_lease("h1", ttl=10)
        pub = self.coord.submit_write("v1")

        self.coord.advance(9)
        self.assertIsNone(pub.published_at)
        self.assertIs(self.coord.get_lease(g1.lease_id).state, LeaseState.ACTIVE)

        self.coord.advance(1)  # t=10 == deadline
        self.assertEqual(pub.published_at, 10.0)
        self.assertEqual(pub.publish_reason, "all_expired")
        lease = self.coord.get_lease(g1.lease_id)
        self.assertIs(lease.state, LeaseState.EXPIRED)
        self.assertEqual(lease.expired_at, 10.0)
        self.assertEqual(self.coord.generation, 1)

    def test_mixed_ack_and_expiry_waits_for_last_deadline(self) -> None:
        g1 = self.coord.request_lease("acker", ttl=10)
        g2 = self.coord.request_lease("silent", ttl=10)
        pub = self.coord.submit_write("v1")

        self.clock.advance(2)
        result = self.coord.acknowledge(g1.lease_id)
        self.assertTrue(result.accepted)
        self.assertIsNone(pub.published_at)
        self.assertEqual(set(pub.outstanding_lease_ids()), {g2.lease_id})

        self.coord.advance(8)  # t=10
        self.assertEqual(pub.published_at, 10.0)
        self.assertEqual(pub.publish_reason, "mixed_ack_and_expiry")
        self.assertEqual(pub.acked_lease_ids, {g1.lease_id})
        self.assertEqual(pub.expired_lease_ids, {g2.lease_id})

    def test_parked_request_waits_for_publication_then_gets_new_generation(
        self,
    ) -> None:
        old = self.coord.request_lease("old-holder", ttl=10)
        pub = self.coord.submit_write("v1")

        self.clock.advance(1)
        wait = self.coord.request_lease("waiting-node", ttl=10)
        self.assertIsInstance(wait, LeaseWait)
        self.assertFalse(wait.ready)
        self.assertEqual(wait.publication_id, pub.publication_id)
        self.assertEqual(self.coord.generation, 0)  # not published yet

        self.coord.acknowledge(old.lease_id)  # sole holder acks at t=1
        self.assertEqual(pub.published_at, 1.0)
        self.assertTrue(wait.ready)
        grant = wait.result()
        self.assertEqual(grant.generation, 1)
        self.assertEqual(grant.value, "v1")
        self.assertEqual(grant.deadline, 11.0)  # t=1 + ttl 10

    def test_concurrent_write_while_draining_is_rejected(self) -> None:
        g1 = self.coord.request_lease("h1", ttl=10)
        pub1 = self.coord.submit_write("v1")
        with self.assertRaises(PublicationInProgressError):
            self.coord.submit_write("v2")
        self.coord.acknowledge(g1.lease_id)
        self.assertEqual(pub1.published_at, 0.0)
        pub2 = self.coord.submit_write("v2")
        self.assertEqual(pub2.target_generation, 2)
        self.assertEqual(pub2.drain_generation, 1)


class LateAckTests(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = VirtualClock(0.0)
        self.coord = Coordinator(clock=self.clock, initial_value="v0")

    def test_unknown_and_duplicate_acks_are_safe(self) -> None:
        unknown = self.coord.acknowledge("lease-does-not-exist", holder="x")
        self.assertEqual(unknown.outcome, AckOutcome.UNKNOWN_LEASE)
        self.assertFalse(unknown.accepted)

        g1 = self.coord.request_lease("h1", ttl=10)
        # No publication/drain exists yet: an ack for an active lease is a
        # stale-generation verdict and must not terminate the lease.
        first = self.coord.acknowledge(g1.lease_id)
        self.assertEqual(first.outcome, AckOutcome.STALE_GENERATION)
        self.assertIs(self.coord.get_lease(g1.lease_id).state, LeaseState.ACTIVE)

        pub = self.coord.submit_write("v1")
        recorded = self.coord.acknowledge(g1.lease_id)
        self.assertEqual(recorded.outcome, AckOutcome.RECORDED)
        self.assertEqual(pub.published_at, 0.0)
        duplicate = self.coord.acknowledge(g1.lease_id)
        self.assertEqual(duplicate.outcome, AckOutcome.DUPLICATE)

    def test_late_old_generation_ack_during_next_round_never_blocks_it(
        self,
    ) -> None:
        # Round 1: gen-0 holder never acks; its deadline publishes v1 at t=10.
        old = self.coord.request_lease("bob", ttl=10)
        p1 = self.coord.submit_write("v1")
        self.coord.advance(10)
        self.assertEqual(p1.published_at, 10.0)
        self.assertEqual(self.coord.generation, 1)

        # Round 2: a gen-1 holder is draining when the old gen-0 ack arrives.
        new = self.coord.request_lease("carol", ttl=10)  # t=10 -> deadline 20
        self.clock.advance(4)  # t=14
        p2 = self.coord.submit_write("v2")
        self.assertEqual(set(p2.lease_ids), {new.lease_id})

        self.clock.advance(1)  # t=15: the stale gen-0 confirmation arrives
        late = self.coord.acknowledge(old.lease_id, holder="bob")
        self.assertEqual(late.outcome, AckOutcome.LATE_AFTER_EXPIRY)
        self.assertEqual(late.publication_id, p1.publication_id)
        self.assertFalse(p2.published_at is not None)
        self.assertEqual(set(p2.outstanding_lease_ids()), {new.lease_id})
        late_event = self.coord.events_of("ack_late_after_expiry")[-1]
        self.assertEqual(late_event.detail["generation"], 0)
        self.assertEqual(
            late_event.detail["current_publication"], p2.publication_id
        )

        # Round 2 completes normally on the gen-1 holder's confirmation.
        self.clock.advance(1)  # t=16
        recorded = self.coord.acknowledge(new.lease_id, holder="carol")
        self.assertEqual(recorded.outcome, AckOutcome.RECORDED)
        self.assertEqual(p2.published_at, 16.0)
        self.assertEqual(self.coord.value, "v2")


class TransportAdapterTests(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = VirtualClock(0.0)
        self.net = InMemoryTransport(self.clock)
        self.coord = Coordinator(
            clock=self.clock, initial_value="v0", notifier=self.net
        )
        self.net.register("node-a")

    def test_revocation_queued_for_disconnected_node_and_flushed_on_reconnect(
        self,
    ) -> None:
        grant = self.coord.request_lease("node-a", ttl=10)
        self.net.disconnect("node-a")
        pub = self.coord.submit_write("v1")

        self.assertEqual(len(self.net.pending_undelivered("node-a")), 1)
        self.assertEqual(self.net.poll_node("node-a"), [])
        # The coordinator still drained nothing because the holder is silent;
        # the publication waits for the lease deadline.
        self.assertIsNone(pub.published_at)

        flushed = self.net.connect("node-a")
        self.assertEqual(len(flushed), 1)
        messages = self.net.poll_node("node-a")
        self.assertEqual(len(messages), 1)
        self.assertEqual(messages[0].kind, "revocation")
        self.assertEqual(messages[0].data["lease_id"], grant.lease_id)

    def test_node_outbox_ack_flushes_to_coordinator_inbox(self) -> None:
        # Connected send lands in the coordinator mailbox immediately.
        env = self.net.send_ack(
            lease_id="lease-x", holder="node-a", generation=0
        )
        self.assertEqual(env.recipient, "__coordinator__")
        processed = self.coord.drain_transport(self.net)
        self.assertEqual(len(processed), 1)
        _envelope, result = processed[0]
        self.assertEqual(result.outcome, AckOutcome.UNKNOWN_LEASE)

        # Disconnected send parks in the node outbox until reconnect.
        self.net.disconnect("node-a")
        queued = self.net.send_ack(
            lease_id="lease-y", holder="node-a", generation=0
        )
        self.assertEqual(len(self.net.pending_outbox("node-a")), 1)
        self.assertEqual(self.net.poll_coordinator(), [])
        flushed = self.net.connect("node-a")
        self.assertIn(queued, flushed)
        processed = self.coord.drain_transport(self.net)
        self.assertEqual(len(processed), 1)
        self.assertEqual(processed[0][1].lease_id, "lease-y")


class ReadNodeCacheTests(unittest.TestCase):
    def test_cache_serves_reads_and_reacquires_after_expiry(self) -> None:
        clock = VirtualClock(0.0)
        coord = Coordinator(clock=clock, initial_value="v0")
        node = ReadNode("reader", coord, transport=None, clock=clock)

        grant = node.acquire(ttl=10)
        self.assertIsInstance(grant, LeaseGrant)
        self.assertEqual(node.cached_read(), "v0")
        self.assertEqual(node.cache_hits, 1)
        outcome = node.read()
        self.assertTrue(outcome.ok)
        self.assertEqual(outcome.status, "cache_hit")
        self.assertEqual(outcome.generation, 0)
        self.assertEqual(node.cache_hits, 2)

        clock.advance(10)  # lease deadline reached
        self.assertIs(node.cached_read(), CACHE_MISS)
        outcome = node.read()  # cache miss -> fresh lease for current gen
        self.assertEqual(outcome.status, "fresh_grant")
        self.assertEqual(outcome.value, "v0")
        self.assertEqual(outcome.generation, 0)

    def test_direct_confirm_invalidates_cache_and_publishes(self) -> None:
        clock = VirtualClock(0.0)
        coord = Coordinator(clock=clock, initial_value="v0")
        node = ReadNode("holder", coord, transport=None, clock=clock)
        node.acquire(ttl=10)

        pub = coord.submit_write("v1")
        self.assertIsNone(pub.published_at)

        result = node.confirm_deactivation()  # direct coordinator call
        self.assertEqual(result.accepted, True)
        self.assertEqual(pub.published_at, 0.0)
        self.assertTrue(node.cache_revoked)
        self.assertIs(node.cached_read(), CACHE_MISS)

        outcome = node.read()  # reacquires the new generation
        self.assertEqual(outcome.status, "fresh_grant")
        self.assertEqual(outcome.value, "v1")
        self.assertEqual(outcome.generation, 1)

    def test_read_returns_waiting_until_publication_resolves(self) -> None:
        clock = VirtualClock(0.0)
        coord = Coordinator(clock=clock, initial_value="v0")
        holder = ReadNode("holder", coord, transport=None, clock=clock)
        waiter = ReadNode("waiter", coord, transport=None, clock=clock)
        holder.acquire(ttl=10)

        pub = coord.submit_write("v1")
        outcome = waiter.read()
        self.assertEqual(outcome.status, "waiting")
        self.assertIsNotNone(waiter.pending)
        self.assertFalse(waiter.pending.ready)

        holder.confirm_deactivation()  # sole holder acks -> publish at t=0
        self.assertEqual(pub.published_at, 0.0)

        outcome = waiter.read()
        self.assertEqual(outcome.status, "cache_hit")
        self.assertEqual(outcome.value, "v1")
        self.assertEqual(outcome.generation, 1)


if __name__ == "__main__":
    unittest.main()
