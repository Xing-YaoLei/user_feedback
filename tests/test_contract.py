"""Contract-level tests: stored outcome, receipts, and terminal-state semantics."""

from __future__ import annotations

import unittest

from delayed_publish import (
    AdvanceReport,
    NotificationStatus,
    TargetMode,
)
from support import DelayedPublishTestCase


class StoredOutcomeTests(DelayedPublishTestCase):
    def test_locked_target_lost_is_queryable_after_retries(self) -> None:
        self.broker.route("orders", "main")
        publisher = self._publisher()
        publisher.schedule("n1", route="orders", delay=10)
        self.broker.delete_queue("main")

        publisher.advance(seconds=10)
        publisher.advance(seconds=100)
        cancel = publisher.cancel("n1")

        self.assertFalse(cancel.accepted)
        self.assertEqual(cancel.result.status, NotificationStatus.LOCKED_TARGET_LOST)
        self.assertIn("advance", cancel.reason)
        self.assertEqual(publisher.get("n1"), cancel.result)

    def test_cancel_is_available_even_after_target_was_unavailable(self) -> None:
        publisher = self._publisher()
        publisher.schedule("n1", route="orders", delay=10, target_mode="resolve_at_due")
        publisher.advance(seconds=10)

        result = publisher.cancel("n1")
        self.assertFalse(result.accepted)
        self.assertEqual(result.status, NotificationStatus.TARGET_UNAVAILABLE)
        self.assertEqual(result.result.accepted_action, "advance")

    def test_terminal_results_are_not_in_pending_and_are_immutable_snapshots(self) -> None:
        self.broker.route("orders", "main")
        publisher = self._publisher()
        pending = publisher.schedule("n1", route="orders", delay=10)
        self.assertPending(pending)

        publisher.advance(seconds=10)
        delivered = publisher.get("n1")
        self.assertDelivered(delivered, queue_name="main")
        self.assertEqual(publisher.pending(), [])
        self.assertIn("n1", publisher)
        with self.assertRaises(Exception):
            delivered.status = NotificationStatus.PENDING  # type: ignore[misc]

    def test_advance_report_is_empty_when_nothing_is_due(self) -> None:
        self.broker.route("orders", "main")
        publisher = self._publisher()
        publisher.schedule("n1", route="orders", delay=100)
        report = publisher.advance(seconds=50)
        self.assertIsInstance(report, AdvanceReport)
        self.assertEqual(report.processed, ())
        self.assertEqual(report.now, 1_050)


class ReceiptContentTests(DelayedPublishTestCase):
    def test_receipt_names_the_actual_queue_instance_and_mode(self) -> None:
        publisher = self._publisher()
        self.broker.route("alerts", "main")
        publisher.schedule("n1", route="alerts", payload={"x": 1}, delay=5)
        publisher.advance(seconds=5)

        receipt = publisher.get("n1").receipt
        self.assertEqual(receipt.queue_name, "main")
        self.assertEqual(receipt.queue_instance_id, self.queue.instance_id)
        self.assertEqual(receipt.target_mode, TargetMode.LOCK_AT_SUBMIT)
        self.assertEqual(receipt.scheduled_for, 1_005)
        self.assertEqual(receipt.delivered_at, 1_005)
        self.assertEqual(receipt.payload, {"x": 1})
        self.assertIs(publisher.get("n1").payload, receipt.payload)

    def test_late_bound_receipt_reports_resolved_instance_not_name_only(self) -> None:
        publisher = self._publisher()
        self.broker.route("orders", "main")
        publisher.schedule("n1", route="orders", delay=5, target_mode="resolve_at_due")

        self.broker.delete_queue("main")
        replaced = self.broker.recreate_queue("main")

        publisher.advance(seconds=5)
        receipt = publisher.get("n1").receipt
        self.assertEqual(receipt.queue_name, "main")
        self.assertEqual(receipt.queue_instance_id, replaced.instance_id)
        self.assertNotEqual(receipt.queue_instance_id, self.queue.instance_id)
        self.assertEqual(receipt.target_mode, TargetMode.RESOLVE_AT_DUE)

    def test_no_receipt_for_non_delivered_outcomes(self) -> None:
        publisher = self._publisher()
        self.broker.route("lost", "main")
        publisher.schedule("lost", route="lost", delay=5)
        self.broker.delete_queue("main")
        self.broker.unroute("gone")
        publisher.schedule("gone", route="gone", delay=5, target_mode="resolve_at_due")
        publisher.schedule("cxl", route="lost", delay=5, target_mode="resolve_at_due")
        publisher.cancel("cxl")

        publisher.advance(seconds=5)
        for nid in ("lost", "gone", "cxl"):
            self.assertIsNone(publisher.get(nid).receipt, nid)
            self.assertIsNone(publisher.get(nid).delivered_to, nid)


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
