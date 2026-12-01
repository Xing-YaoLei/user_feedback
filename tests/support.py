"""Reusable assertions and fixtures for the delayed-publish tests.

These helpers keep each test short while still asserting on the *observable*
artefacts: recorded state, actual destination instance, and receipt.
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

WORKSPACE = Path(__file__).resolve().parents[1]
if str(WORKSPACE) not in sys.path:  # allow plain ``python -m unittest discover``
    sys.path.insert(0, str(WORKSPACE))

from delayed_publish import (  # noqa: E402  (import after sys.path setup)
    DelayedPublisher,
    DeliveryReceipt,
    InMemoryBroker,
    ManualClock,
    NotificationResult,
    NotificationStatus,
    QueueRef,
)


class DelayedPublishTestCase(unittest.TestCase):
    """Shared fixture: a clock, a broker and one live ``main`` queue."""

    def setUp(self) -> None:
        self.clock = ManualClock(start=1_000)
        self.broker = InMemoryBroker(instance_prefix="inst")
        self.queue = self.broker.create_queue("main")
        self.publisher = DelayedPublisher(self.clock, self.broker)

    def _publisher(self) -> DelayedPublisher:
        """Return the fixture publisher (stable within one test)."""

        return self.publisher

    # -- assertion helpers ----------------------------------------------
    def assertPending(self, result: NotificationResult) -> None:
        self.assertEqual(result.status, NotificationStatus.PENDING)
        self.assertFalse(result.is_terminal)

    def assertDelivered(
        self, result: NotificationResult, *, queue_name: str, instance_id: str | None = None
    ) -> DeliveryReceipt:
        self.assertEqual(result.status, NotificationStatus.DELIVERED, result.reason)
        self.assertIsNotNone(result.receipt)
        receipt = result.receipt
        self.assertIsInstance(receipt, DeliveryReceipt)
        self.assertEqual(receipt.queue_name, queue_name)
        if instance_id is not None:
            self.assertEqual(receipt.queue_instance_id, instance_id)
        self.assertEqual(receipt.notification_id, result.notification_id)
        self.assertEqual(result.delivered_to, receipt.destination)
        self.assertEqual(receipt.target_mode, result.target_mode)
        self.assertEqual(receipt.scheduled_for, result.due_at)
        self.assertEqual(receipt.delivered_at, result.finished_at)
        self.assertEqual(receipt.payload, result.payload)
        self.assertIsNotNone(receipt.receipt_id)
        return receipt

    def assertStatus(self, result: NotificationResult, status: NotificationStatus) -> None:
        self.assertEqual(result.status, status, result.reason)

    def assertDestination(self, result: NotificationResult, expected: QueueRef) -> None:
        self.assertEqual(result.delivered_to, expected)

    def message_ids(self, queue_name: str) -> list[str]:
        return self.broker.message_ids(queue_name)
