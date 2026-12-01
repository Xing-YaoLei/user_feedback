"""两类阻断情形分别报告原因：订阅已撤销 / 同一失败自动重试执行中。"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

# 兼容 discover / 单模块 dotted / 直接运行文件三种启动方式。
_TESTS_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(_TESTS_DIR))
sys.path.insert(0, str(_TESTS_DIR.parent))

from broker_redeliver import RejectReason  # noqa: E402
from support import make_clock, make_request, make_world  # noqa: E402


class RevokedSubscriptionGuardTests(unittest.TestCase):
    def test_revoked_subscription_reports_revoked_reason_without_delivery(self) -> None:
        world = make_world()
        world.subscriptions.revoke("sub-notify-001", at=world.clock.now())

        result = world.service.redeliver(
            world.scenario.record("notify"),
            "sub-notify-001",
            make_request("REQ-REVOKED-1"),
        )

        self.assertFalse(result.accepted)
        self.assertIsNone(result.receipt)
        self.assertEqual(result.reason, RejectReason.SUBSCRIPTION_REVOKED)
        self.assertIn("撤销", result.message)
        # 阻断请求不产生下游消息，也不留下成功回执。
        self.assertEqual(world.broker.sent_count, 0)
        self.assertIsNone(world.receipts.get("REQ-REVOKED-1"))

    def test_revoked_reason_is_distinct_from_retry_reason(self) -> None:
        world = make_world()
        world.subscriptions.revoke("sub-notify-001", at=world.clock.now())
        world.retries.start("flt-notify-001")  # 同时存在自动重试

        result = world.service.redeliver(
            world.scenario.record("notify"),
            "sub-notify-001",
            make_request("REQ-REVOKED-2"),
        )
        # 确定性优先级：先报告订阅撤销。
        self.assertEqual(result.reason, RejectReason.SUBSCRIPTION_REVOKED)
        self.assertEqual(world.broker.sent_count, 0)


class AutoRetryGuardTests(unittest.TestCase):
    def test_active_auto_retry_for_same_failure_blocks_with_distinct_reason(self) -> None:
        world = make_world()
        world.retries.start("flt-notify-001", ttl_seconds=300)

        result = world.service.redeliver(
            world.scenario.record("notify"),
            "sub-notify-001",
            make_request("REQ-RETRY-1"),
        )

        self.assertFalse(result.accepted)
        self.assertIsNone(result.receipt)
        self.assertEqual(result.reason, RejectReason.AUTO_RETRY_IN_PROGRESS)
        self.assertIn("自动重试", result.message)
        self.assertIn("flt-notify-001", result.message)
        self.assertEqual(world.broker.sent_count, 0)
        self.assertIsNone(world.receipts.get("REQ-RETRY-1"))

    def test_auto_retry_for_another_failure_does_not_block(self) -> None:
        world = make_world()
        # 对账分支的失败在自动重试，与通知分支的失败实例不同。
        world.retries.start("flt-settle-001", ttl_seconds=300)

        result = world.service.redeliver(
            world.scenario.record("notify"),
            "sub-notify-001",
            make_request("REQ-RETRY-2"),
        )
        self.assertTrue(result.ok, result.message)
        self.assertEqual(world.broker.sent_count, 1)
        self.assertEqual(world.broker.sent[0].destination, "q.notify.main")

    def test_retry_finished_then_manual_redelivery_accepted(self) -> None:
        world = make_world()
        world.retries.start("flt-notify-001", ttl_seconds=300)

        blocked = world.service.redeliver(
            world.scenario.record("notify"),
            "sub-notify-001",
            make_request("REQ-RETRY-BLOCKED"),
        )
        self.assertEqual(blocked.reason, RejectReason.AUTO_RETRY_IN_PROGRESS)

        # 自动重试显式结束（无论成功失败，执行窗口已关闭）。
        world.retries.finish("flt-notify-001")
        allowed = world.service.redeliver(
            world.scenario.record("notify"),
            "sub-notify-001",
            make_request("REQ-RETRY-DONE"),
        )
        self.assertTrue(allowed.ok, allowed.message)
        self.assertEqual(world.broker.sent_count, 1)

    def test_retry_ttl_expiry_under_controllable_clock_lifts_guard(self) -> None:
        clock = make_clock()
        world = make_world(clock=clock)
        world.retries.start("flt-notify-001", ttl_seconds=60, now=clock.now())

        # t=0：重试窗口内，阻断。
        blocked_now = world.service.redeliver(
            world.scenario.record("notify"),
            "sub-notify-001",
            make_request("REQ-TTL-0"),
        )
        self.assertEqual(blocked_now.reason, RejectReason.AUTO_RETRY_IN_PROGRESS)

        # t=30s：仍在 60s 窗口内，依然阻断。
        clock.advance(seconds=30)
        blocked_mid = world.service.redeliver(
            world.scenario.record("notify"),
            "sub-notify-001",
            make_request("REQ-TTL-30"),
        )
        self.assertEqual(blocked_mid.reason, RejectReason.AUTO_RETRY_IN_PROGRESS)

        # t=61s：TTL 过期，视为自动重试已不在执行，手动返投受理。
        clock.advance(seconds=31)
        allowed = world.service.redeliver(
            world.scenario.record("notify"),
            "sub-notify-001",
            make_request("REQ-TTL-61"),
        )
        self.assertTrue(allowed.ok, allowed.message)
        self.assertEqual(world.broker.sent_count, 1)
        self.assertEqual(allowed.receipt.created_at, clock.now())


if __name__ == "__main__":
    unittest.main(verbosity=2)
