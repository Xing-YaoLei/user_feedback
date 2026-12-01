"""入参/记录/路由边界校验，以及可控时钟与投递失败回执。"""

from __future__ import annotations

import unittest
import sys
from datetime import datetime, timezone
from pathlib import Path

# 兼容 discover / 单模块 dotted / 直接运行文件三种启动方式。
_TESTS_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(_TESTS_DIR))
sys.path.insert(0, str(_TESTS_DIR.parent))

from broker_redeliver import (  # noqa: E402
    BrokerDispatchError,
    DeliveryRecord,
    DeliveryStatus,
    FailureInfo,
    ReceiptStatus,
    RejectReason,
)
from support import make_clock, make_request, make_world  # noqa: E402


class RequestValidationTests(unittest.TestCase):
    def test_unknown_record_id_reported(self) -> None:
        world = make_world()
        result = world.service.redeliver_by_record_id(
            "dr-does-not-exist", "sub-notify-001", make_request("REQ-V-1")
        )
        self.assertFalse(result.accepted)
        self.assertEqual(result.reason, RejectReason.RECORD_NOT_FOUND)
        self.assertEqual(world.broker.sent_count, 0)

    def test_delivered_record_is_not_redeliverable(self) -> None:
        world = make_world()
        result = world.service.redeliver(
            world.scenario.record("risk"),
            "sub-risk-001",
            make_request("REQ-V-2"),
        )
        self.assertFalse(result.accepted)
        self.assertEqual(result.reason, RejectReason.RECORD_NOT_FAILED)
        self.assertIn("delivered", result.message)
        self.assertEqual(world.broker.sent_count, 0)

    def test_subscription_identity_mismatch_rejected(self) -> None:
        world = make_world()
        result = world.service.redeliver(
            world.scenario.record("notify"),
            "sub-risk-001",  # 故意传成另一条分支的稳定身份
            make_request("REQ-V-3"),
        )
        self.assertFalse(result.accepted)
        self.assertEqual(result.reason, RejectReason.SUBSCRIPTION_ID_MISMATCH)
        self.assertEqual(world.broker.sent_count, 0)

    def test_unknown_subscription_reported(self) -> None:
        world = make_world()
        # 记录自身就属于一个目录中不存在的稳定订阅。
        ghost_record = DeliveryRecord(
            record_id="dr-ghost-001",
            publish_id="PUB-ORDER-223",
            topic="order.created",
            subscription_id="sub-ghost-001",
            queue_alias="queue.ghost.main",
            status=DeliveryStatus.FAILED,
            failure=FailureInfo(
                failure_id="flt-ghost-001",
                cause="DOWNSTREAM_TIMEOUT",
                occurred_at=world.clock.now(),
            ),
            created_at=world.clock.now(),
        )
        result = world.service.redeliver(
            ghost_record,
            "sub-ghost-001",
            make_request("REQ-V-4"),
        )
        self.assertFalse(result.accepted)
        self.assertEqual(result.reason, RejectReason.SUBSCRIPTION_NOT_FOUND)
        self.assertEqual(world.broker.sent_count, 0)

    def test_unresolved_queue_alias_reported(self) -> None:
        world = make_world()
        # 订阅当前别名指向一个未注册的队列别名（配置缺失）。
        world.subscriptions.get("sub-notify-001").queue_alias = "queue.alias.gone"
        result = world.service.redeliver(
            world.scenario.record("notify"),
            "sub-notify-001",
            make_request("REQ-V-5"),
        )
        self.assertFalse(result.accepted)
        self.assertEqual(result.reason, RejectReason.QUEUE_ALIAS_UNRESOLVED)
        self.assertEqual(world.broker.sent_count, 0)


class DispatchFailureTests(unittest.TestCase):
    def test_broker_failure_keeps_failed_receipt_but_does_not_raise(self) -> None:
        world = make_world(fail_with=BrokerDispatchError("下游 503"))
        result = world.service.redeliver(
            world.scenario.record("notify"),
            "sub-notify-001",
            make_request("REQ-FAIL-1"),
        )
        # 已受理（回执已落），但投递终态为失败，原因码可区分。
        self.assertTrue(result.accepted)
        self.assertEqual(result.status, ReceiptStatus.DISPATCH_FAILED)
        self.assertEqual(result.reason, RejectReason.DISPATCH_FAILED)
        receipt = world.service.query_receipt("REQ-FAIL-1")
        self.assertIsNotNone(receipt)
        self.assertEqual(receipt.status, ReceiptStatus.DISPATCH_FAILED)
        self.assertIn("503", receipt.error)


class ControllableClockTests(unittest.TestCase):
    def test_receipt_and_message_timestamps_come_from_clock(self) -> None:
        clock = make_clock(datetime(2026, 6, 1, 8, 30, tzinfo=timezone.utc))
        world = make_world(clock=clock)
        result = world.service.redeliver(
            world.scenario.record("notify"),
            "sub-notify-001",
            make_request("REQ-CLOCK-1"),
        )
        self.assertTrue(result.ok, result.message)
        self.assertEqual(result.receipt.created_at, clock.now())
        self.assertEqual(result.receipt.dispatched_at, clock.now())
        self.assertEqual(world.broker.sent[0].message.created_at, clock.now())


if __name__ == "__main__":
    unittest.main(verbosity=2)
