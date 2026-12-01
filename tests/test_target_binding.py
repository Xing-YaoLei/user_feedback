"""Lock-at-submit versus resolve-at-due, including delete/recreate."""

from __future__ import annotations

import unittest

from delayed_publish import (
    NotificationStatus,
    QueueRef,
    TargetMode,
    TargetUnavailableError,
)
from support import DelayedPublishTestCase


class LockAtSubmitTests(DelayedPublishTestCase):
    def test_locks_instance_at_submit_and_delivers_there(self) -> None:
        self.broker.route("orders", "main")
        result = self._publisher().schedule(
            "n-lock",
            route="orders",
            payload={"id": 1},
            delay=300,
            target_mode=TargetMode.LOCK_AT_SUBMIT,
        )
        self.assertPending(result)
        self.assertEqual(result.locked_target, self.queue)

        self._publisher().advance(seconds=299)
        self.assertStatus(self._publisher().get("n-lock"), NotificationStatus.PENDING)
        self.assertEqual(self.message_ids("main"), [])

        self._publisher().advance(seconds=1)
        delivered = self._publisher().get("n-lock")
        receipt = self.assertDelivered(delivered, queue_name="main")
        self.assertDestination(delivered, self.queue)
        self.assertEqual(delivered.locked_target, self.queue)
        self.assertEqual(receipt.queue_instance_id, self.queue.instance_id)
        self.assertEqual(receipt.target_mode, TargetMode.LOCK_AT_SUBMIT)
        self.assertEqual(self.message_ids("main"), ["n-lock"])

    def test_routing_change_does_not_affect_locked_target(self) -> None:
        self.broker.route("orders", "main")
        other = self.broker.create_queue("other")
        publisher = self._publisher()
        publisher.schedule("n-lock", route="orders", delay=10, target_mode="lock_at_submit")

        self.broker.route("orders", "other")
        publisher.advance(seconds=10)

        result = publisher.get("n-lock")
        self.assertDelivered(result, queue_name="main")
        self.assertEqual(result.delivered_to, self.queue)
        self.assertEqual(self.message_ids("main"), ["n-lock"])
        self.assertEqual(self.broker.message_ids("other"), [])

    def test_deleted_locked_instance_reports_original_target_lost(self) -> None:
        self.broker.route("orders", "main")
        publisher = self._publisher()
        publisher.schedule("n-lock", route="orders", delay=60, target_mode="lock_at_submit")

        self.broker.delete_queue("main")
        publisher.advance(seconds=60)

        result = publisher.get("n-lock")
        self.assertStatus(result, NotificationStatus.LOCKED_TARGET_LOST)
        self.assertIsNone(result.receipt)
        self.assertIsNone(result.delivered_to)
        # The vanished instance is still named, and the message never landed
        # anywhere -- not even on a recreated queue with the same name.
        self.assertEqual(result.locked_target, self.queue)
        self.assertIn(self.queue.instance_id, result.reason)
        self.assertEqual(self.broker.deliveries(), [])
        self.assertTrue(result.is_terminal)

    def test_recreated_same_name_does_not_satisfy_locked_target(self) -> None:
        self.broker.route("orders", "main")
        publisher = self._publisher()
        publisher.schedule("n-lock", route="orders", delay=60, target_mode="lock_at_submit")

        self.broker.delete_queue("main")
        recreated = self.broker.recreate_queue("main")
        self.assertNotEqual(recreated.instance_id, self.queue.instance_id)

        publisher.advance(seconds=60)
        result = publisher.get("n-lock")
        self.assertStatus(result, NotificationStatus.LOCKED_TARGET_LOST)
        self.assertEqual(result.locked_target, self.queue)
        self.assertNotEqual(result.locked_target, recreated)
        self.assertEqual(self.broker.deliveries(), [])

    def test_schedule_fails_fast_when_route_has_no_target(self) -> None:
        publisher = self._publisher()
        with self.assertRaises(TargetUnavailableError):
            publisher.schedule("n-bad", route="missing", delay=5)
        self.assertNotIn("n-bad", publisher)

    def test_schedule_fails_when_queue_name_was_deleted(self) -> None:
        self.broker.route("orders", "main")
        self.broker.delete_queue("main")
        publisher = self._publisher()
        with self.assertRaises(TargetUnavailableError):
            publisher.schedule("n-bad", route="orders", delay=5)


class ResolveAtDueTests(DelayedPublishTestCase):
    def test_resolves_only_when_due(self) -> None:
        self.broker.route("orders", "main")
        publisher = self._publisher()
        result = publisher.schedule(
            "n-late", route="orders", delay=60, target_mode=TargetMode.RESOLVE_AT_DUE
        )
        self.assertIsNone(result.locked_target)

        other = self.broker.create_queue("other")
        self.broker.route("orders", "other")
        publisher.advance(seconds=60)

        delivered = publisher.get("n-late")
        self.assertDelivered(delivered, queue_name="other")
        self.assertEqual(delivered.delivered_to, other)
        self.assertEqual(self.broker.message_ids("other"), ["n-late"])
        self.assertEqual(self.broker.message_ids("main"), [])

    def test_route_removed_before_due_reports_target_unavailable(self) -> None:
        self.broker.route("orders", "main")
        publisher = self._publisher()
        publisher.schedule("n-late", route="orders", delay=60, target_mode="resolve_at_due")

        self.broker.unroute("orders")
        publisher.advance(seconds=60)

        result = publisher.get("n-late")
        self.assertStatus(result, NotificationStatus.TARGET_UNAVAILABLE)
        self.assertIn("orders", result.reason)
        self.assertIsNone(result.receipt)

    def test_queue_deleted_and_not_recreated_reports_target_unavailable(self) -> None:
        self.broker.route("orders", "main")
        publisher = self._publisher()
        publisher.schedule("n-late", route="orders", delay=60, target_mode="resolve_at_due")
        self.broker.delete_queue("main")

        publisher.advance(seconds=60)
        result = publisher.get("n-late")
        self.assertStatus(result, NotificationStatus.TARGET_UNAVAILABLE)
        self.assertIsNone(result.receipt)


class CombinedScenarioTests(DelayedPublishTestCase):
    def test_both_modes_registered_together_survive_reroute_and_recreate(self) -> None:
        """The headline scenario: register both, reroute + recreate, go due."""

        publisher = self._publisher()
        self.broker.route("alerts", "main")
        self.broker.route("reports", "main")
        original = self.queue

        locked = publisher.schedule(
            "n-locked", route="alerts", payload={"kind": "locked"},
            due_at=1_100, target_mode="lock_at_submit",
        )
        late = publisher.schedule(
            "n-late", route="reports", payload={"kind": "late"},
            due_at=1_100, target_mode="resolve_at_due",
        )
        self.assertEqual(locked.locked_target, original)
        self.assertIsNone(late.locked_target)

        # While both are pending: the duty officer re-points routing and the
        # queue is deleted then re-created under the very same name.
        new_queue = self.broker.create_queue("hot")
        self.broker.route("alerts", "hot")
        self.broker.route("reports", "hot")
        self.broker.delete_queue("main")
        rebuilt = self.broker.recreate_queue("main")
        self.assertNotEqual(rebuilt.instance_id, original.instance_id)

        report = publisher.advance(to=1_100)
        self.assertEqual(set(report.by_id()), {"n-locked", "n-late"})

        locked_result = publisher.get("n-locked")
        late_result = publisher.get("n-late")

        # Locked notification: the original instance is gone -> explicit loss.
        self.assertStatus(locked_result, NotificationStatus.LOCKED_TARGET_LOST)
        self.assertEqual(locked_result.locked_target, original)
        self.assertIsNone(locked_result.receipt)

        # Late-bound notification: follows the new route to the new queue.
        receipt = self.assertDelivered(late_result, queue_name="hot")
        self.assertEqual(late_result.delivered_to, new_queue)
        self.assertEqual(receipt.queue_instance_id, new_queue.instance_id)

        # Actual destinations at the broker level.
        self.assertEqual(self.broker.message_ids("hot"), ["n-late"])
        self.assertEqual(self.broker.message_ids("main"), [])
        self.assertEqual(self.broker.deliveries()[0].queue, new_queue)

    def test_both_modes_registered_then_same_name_rebuilt(self) -> None:
        """No reroute: only delete/recreate under the same name, then go due."""

        publisher = self._publisher()
        self.broker.route("alerts", "main")
        self.broker.route("reports", "main")
        original = self.queue

        publisher.schedule(
            "n-locked", route="alerts", payload={"kind": "locked"},
            due_at=1_100, target_mode="lock_at_submit",
        )
        publisher.schedule(
            "n-late", route="reports", payload={"kind": "late"},
            due_at=1_100, target_mode="resolve_at_due",
        )

        self.broker.delete_queue("main")
        rebuilt = self.broker.recreate_queue("main")

        publisher.advance(to=1_100)

        locked = publisher.get("n-locked")
        self.assertStatus(locked, NotificationStatus.LOCKED_TARGET_LOST)
        self.assertEqual(locked.locked_target, original)
        self.assertNotEqual(locked.locked_target, rebuilt)
        self.assertIsNone(locked.receipt)

        late = publisher.get("n-late")
        receipt = self.assertDelivered(late, queue_name="main")
        self.assertEqual(receipt.queue_instance_id, rebuilt.instance_id)
        self.assertEqual(late.delivered_to, rebuilt)

        # Actual broker destinations: only the late-bound message landed.
        self.assertEqual(self.broker.message_ids("main"), ["n-late"])
        self.assertEqual([d.queue for d in self.broker.deliveries()], [rebuilt])

    def test_both_modes_deliver_to_their_own_destinations_without_interference(self) -> None:
        publisher = self._publisher()
        self.broker.route("alerts", "main")
        self.broker.create_queue("secondary")
        self.broker.route("reports", "secondary")

        publisher.schedule("n-locked", route="alerts", delay=30, target_mode="lock_at_submit")
        publisher.schedule("n-late", route="reports", delay=30, target_mode="resolve_at_due")
        publisher.advance(seconds=30)

        self.assertEqual(self.broker.message_ids("main"), ["n-locked"])
        self.assertEqual(self.broker.message_ids("secondary"), ["n-late"])
        self.assertEqual(publisher.get("n-locked").receipt.queue_name, "main")
        self.assertEqual(publisher.get("n-late").receipt.queue_name, "secondary")


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
