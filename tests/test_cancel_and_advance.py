"""Cancel versus advance: first accepted action fixes the outcome."""

from __future__ import annotations

import unittest

from delayed_publish import NotificationStatus, UnknownNotificationError
from support import DelayedPublishTestCase


class CancelFirstTests(DelayedPublishTestCase):
    def test_cancel_before_due_wins_and_blocks_delivery(self) -> None:
        self.broker.route("orders", "main")
        publisher = self._publisher()
        publisher.schedule("n1", route="orders", delay=60)

        cancel = publisher.cancel("n1", reason="operator cancelled")
        self.assertTrue(cancel.accepted)
        self.assertEqual(cancel.status, NotificationStatus.CANCELLED)
        self.assertEqual(cancel.result.accepted_action, "cancel")

        report = publisher.advance(seconds=60)
        self.assertEqual(report.processed, ())

        result = publisher.get("n1")
        self.assertStatus(result, NotificationStatus.CANCELLED)
        self.assertEqual(result.accepted_action, "cancel")
        self.assertEqual(result.reason, "operator cancelled")
        self.assertIsNone(result.receipt)
        self.assertEqual(self.broker.deliveries(), [])
        self.assertEqual(publisher.pending(), [])

    def test_repeated_cancel_is_rejected_but_returns_recorded_result(self) -> None:
        self.broker.route("orders", "main")
        publisher = self._publisher()
        publisher.schedule("n1", route="orders", delay=60)
        first = publisher.cancel("n1", reason="first")

        second = publisher.cancel("n1", reason="second")
        self.assertFalse(second.accepted)
        self.assertEqual(second.status, NotificationStatus.CANCELLED)
        self.assertEqual(second.result, first.result)
        self.assertIn("already accepted", second.reason)
        self.assertIn("cancel", second.reason)

    def test_cancel_after_delivery_is_rejected_and_reports_delivered(self) -> None:
        self.broker.route("orders", "main")
        publisher = self._publisher()
        publisher.schedule("n1", route="orders", delay=10)
        publisher.advance(seconds=10)

        cancelled = publisher.cancel("n1")
        self.assertFalse(cancelled.accepted)
        self.assertEqual(cancelled.status, NotificationStatus.DELIVERED)
        self.assertIn("advance", cancelled.reason)
        # Message stays exactly once.
        self.assertEqual(self.broker.message_ids("main"), ["n1"])
        self.assertDelivered(cancelled.result, queue_name="main")


class AdvanceFirstTests(DelayedPublishTestCase):
    def test_advance_first_wins_and_cancel_cannot_rewind(self) -> None:
        self.broker.route("orders", "main")
        publisher = self._publisher()
        publisher.schedule("n1", route="orders", delay=10)

        report = publisher.advance(seconds=10)
        self.assertEqual([r.notification_id for r in report.processed], ["n1"])

        cancel = publisher.cancel("n1")
        self.assertFalse(cancel.accepted)
        self.assertEqual(cancel.result.status, NotificationStatus.DELIVERED)
        self.assertEqual(cancel.result.accepted_action, "advance")

        # Retrying the query still yields the same stored outcome.
        again = publisher.get("n1")
        self.assertEqual(again, cancel.result)
        self.assertEqual(self.broker.message_ids("main"), ["n1"])


class SameMomentTests(DelayedPublishTestCase):
    """Both actions target the same instant; call order decides the winner."""

    def test_cancel_then_advance_at_due_instant(self) -> None:
        self.broker.route("orders", "main")
        publisher = self._publisher()
        publisher.schedule("n1", route="orders", due_at=1_060)

        publisher.clock.set(1_060)  # time reached; no sweep yet
        publisher.cancel("n1")
        report = publisher.advance()  # sweep now sees nothing pending

        self.assertEqual(report.processed, ())
        self.assertStatus(publisher.get("n1"), NotificationStatus.CANCELLED)
        self.assertEqual(self.broker.deliveries(), [])

    def test_advance_then_cancel_at_due_instant(self) -> None:
        self.broker.route("orders", "main")
        publisher = self._publisher()
        publisher.schedule("n1", route="orders", due_at=1_060)

        report = publisher.advance(to=1_060)
        cancel = publisher.cancel("n1")

        self.assertEqual([r.notification_id for r in report.processed], ["n1"])
        self.assertFalse(cancel.accepted)
        self.assertStatus(publisher.get("n1"), NotificationStatus.DELIVERED)
        self.assertEqual(self.broker.message_ids("main"), ["n1"])

    def test_retry_query_after_both_actions_is_stable(self) -> None:
        self.broker.route("orders", "main")
        publisher = self._publisher()
        publisher.schedule("n1", route="orders", due_at=1_060)

        publisher.advance(to=1_060)
        outcomes = {publisher.cancel("n1").result for _ in range(3)}
        outcomes.add(publisher.get("n1"))
        self.assertEqual(len(outcomes), 1)
        self.assertEqual(outcomes.pop().status, NotificationStatus.DELIVERED)

    def test_unknown_notification_raises(self) -> None:
        publisher = self._publisher()
        with self.assertRaises(UnknownNotificationError):
            publisher.get("nope")
        with self.assertRaises(UnknownNotificationError):
            publisher.cancel("nope")


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
