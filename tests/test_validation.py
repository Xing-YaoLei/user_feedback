"""Validation, ordering and input-edge cases for the publisher."""

from __future__ import annotations

import unittest

from delayed_publish import (
    CallableClock,
    DelayedPublisher,
    DuplicateNotificationError,
    InvalidScheduleError,
    ManualClock,
    NotificationStatus,
    QueueAlreadyExistsError,
    QueueGoneError,
    QueueNotFoundError,
    RouteNotFoundError,
    TargetMode,
)
from support import DelayedPublishTestCase


class ValidationTests(DelayedPublishTestCase):
    def test_requires_exactly_one_of_delay_or_due_at(self) -> None:
        publisher = self._publisher()
        with self.assertRaises(InvalidScheduleError):
            publisher.schedule("a", route="r")
        with self.assertRaises(InvalidScheduleError):
            publisher.schedule("b", route="r", delay=1, due_at=1_001)
        with self.assertRaises(InvalidScheduleError):
            publisher.schedule("c", route="r", delay=-1)
        with self.assertRaises(InvalidScheduleError):
            publisher.schedule("d", route="r", due_at=999)
        with self.assertRaises(InvalidScheduleError):
            publisher.schedule("", route="r", delay=1)

    def test_rejects_unknown_target_mode(self) -> None:
        with self.assertRaises(ValueError):
            self._publisher().schedule("a", route="r", delay=1, target_mode="sometimes")

    def test_duplicate_ids_rejected_even_after_settlement(self) -> None:
        self.broker.route("orders", "main")
        publisher = self._publisher()
        publisher.schedule("dup", route="orders", delay=1)
        with self.assertRaises(DuplicateNotificationError):
            publisher.schedule("dup", route="orders", delay=1)
        publisher.advance(seconds=1)
        with self.assertRaises(DuplicateNotificationError):
            publisher.schedule("dup", route="orders", delay=1)

    def test_clock_without_control_methods_requires_manual_move(self) -> None:
        clock = CallableClock(lambda: self.clock.now())
        broker = self.broker
        broker.route("orders", "main")
        publisher = DelayedPublisher(clock, broker)
        publisher.schedule("n1", route="orders", delay=30)

        with self.assertRaises(TypeError):
            publisher.advance(seconds=30)

        self.clock.advance(30)
        report = publisher.advance()
        self.assertEqual([r.notification_id for r in report.processed], ["n1"])


    def test_schedule_many_registers_in_order(self) -> None:
        self.broker.route("orders", "main")
        publisher = self._publisher()
        results = publisher.schedule_many(
            {
                "a": {"route": "orders", "delay": 10, "target_mode": "lock_at_submit"},
                "b": {"route": "orders", "delay": 10, "target_mode": "resolve_at_due"},
            }
        )
        self.assertEqual([r.notification_id for r in results], ["a", "b"])
        self.assertEqual([r.notification_id for r in publisher.pending()], ["a", "b"])
        self.assertEqual(results[0].locked_target, self.queue)
        self.assertIsNone(results[1].locked_target)


class OrderingTests(DelayedPublishTestCase):
    def test_due_notifications_processed_in_registration_order(self) -> None:
        publisher = self._publisher()
        for name in ("c", "a", "b"):
            self.broker.route(name, "main")
            publisher.schedule(name, route=name, delay=10)

        report = publisher.advance(seconds=10)
        self.assertEqual([r.notification_id for r in report.processed], ["c", "a", "b"])
        self.assertEqual(self.broker.message_ids("main"), ["c", "a", "b"])

    def test_advance_is_idempotent(self) -> None:
        self.broker.route("orders", "main")
        publisher = self._publisher()
        publisher.schedule("n1", route="orders", delay=10)

        first = publisher.advance(seconds=10)
        second = publisher.advance()
        third = publisher.advance(seconds=100)

        self.assertEqual(len(first.processed), 1)
        self.assertEqual(second.processed, ())
        self.assertEqual(third.processed, ())
        self.assertEqual(self.broker.message_ids("main"), ["n1"])

    def test_only_reached_notifications_fire(self) -> None:
        self.broker.route("orders", "main")
        publisher = self._publisher()
        publisher.schedule("soon", route="orders", delay=10)
        publisher.schedule("later", route="orders", delay=100)

        publisher.advance(seconds=10)
        self.assertStatus(publisher.get("soon"), NotificationStatus.DELIVERED)
        self.assertStatus(publisher.get("later"), NotificationStatus.PENDING)
        self.assertEqual([r.notification_id for r in publisher.pending()], ["later"])

        publisher.advance(seconds=90)
        self.assertStatus(publisher.get("later"), NotificationStatus.DELIVERED)
        self.assertEqual(self.broker.message_ids("main"), ["soon", "later"])

    def test_advance_with_conflicting_arguments_is_rejected(self) -> None:
        with self.assertRaises(ValueError):
            self._publisher().advance(seconds=1, to=2)


class BrokerAdapterTests(DelayedPublishTestCase):
    def test_broker_tracks_instance_identity(self) -> None:
        first = self.broker.current(queue_name="main")
        self.broker.delete_queue("main")
        rebuilt = self.broker.recreate_queue("main")
        self.assertNotEqual(first, rebuilt)
        self.assertFalse(self.broker.is_live(first))
        self.assertTrue(self.broker.is_live(rebuilt))
        with self.assertRaises(QueueNotFoundError):
            self.broker.current(queue_name="main.old")
        with self.assertRaises(QueueAlreadyExistsError):
            self.broker.create_queue("main")
        with self.assertRaises(QueueGoneError):
            self.broker.publish(first, "x", None)

    def test_route_resolution_errors(self) -> None:
        with self.assertRaises(RouteNotFoundError):
            self.broker.resolve("absent")
        self.broker.route("orders", "main")
        self.broker.delete_queue("main")
        with self.assertRaises(QueueNotFoundError):
            self.broker.resolve("orders")

    def test_receipts_are_unique_and_ordered(self) -> None:
        self.broker.route("orders", "main")
        publisher = self._publisher()
        for i in range(3):
            publisher.schedule(f"n{i}", route="orders", delay=1)
        publisher.advance(seconds=1)

        ids = [publisher.get(f"n{i}").receipt.receipt_id for i in range(3)]
        self.assertEqual(len(set(ids)), 3)
        self.assertEqual(ids, [f"rcpt-{i}" for i in (1, 2, 3)])

    def test_locked_mode_never_publishes_to_recreated_queue(self) -> None:
        self.broker.route("orders", "main")
        publisher = self._publisher()
        publisher.schedule("n1", route="orders", delay=5)
        self.broker.delete_queue("main")
        self.broker.recreate_queue("main")
        publisher.advance(seconds=5)
        self.assertStatus(publisher.get("n1"), NotificationStatus.LOCKED_TARGET_LOST)
        self.assertEqual(self.broker.message_ids("main"), [])


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
