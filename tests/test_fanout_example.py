"""题面主场景断言：一次发布三条分支、两条失败，只补投选中的那一条。"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

# 兼容 discover / 单模块 dotted / 直接运行文件三种启动方式。
_TESTS_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(_TESTS_DIR))
sys.path.insert(0, str(_TESTS_DIR.parent))

from broker_redeliver import DeliveryStatus, ReceiptStatus  # noqa: E402
from support import make_request, make_world  # noqa: E402


class FanoutRedeliveryTests(unittest.TestCase):
    def setUp(self) -> None:
        self.world = make_world()
        self.service = self.world.service
        self.scenario = self.world.scenario
        assert self.scenario is not None

    def test_dead_letter_grouped_by_cause_returns_the_two_failed_branches(self) -> None:
        dead = self.service.find_dead_letters(cause="DOWNSTREAM_TIMEOUT")
        self.assertEqual(
            [record.record_id for record in dead],
            ["dr-notify-001", "dr-settle-001"],
        )
        self.assertTrue(all(record.is_failed for record in dead))

        all_dead = self.service.find_dead_letters()
        self.assertEqual(
            {record.record_id for record in all_dead},
            {"dr-notify-001", "dr-settle-001"},
        )

    def test_redeliver_selected_failed_branch_sends_exactly_one_specified_message(self) -> None:
        notify_record = self.scenario.record("notify")
        result = self.service.redeliver(
            notify_record,
            self.scenario.subscription_id("notify"),
            make_request("REQ-FANOUT-001", reason="超时根因已修复，值班补投通知分支"),
        )

        # 受理并投递成功，回执关联完整链路。
        self.assertTrue(result.ok, result.message)
        self.assertIsNone(result.reason)
        receipt = result.receipt
        assert receipt is not None
        self.assertEqual(receipt.status, ReceiptStatus.DISPATCHED)
        self.assertEqual(receipt.request_id, "REQ-FANOUT-001")
        self.assertEqual(receipt.receipt_id, "RCPT-REQ-FANOUT-001")
        self.assertEqual(receipt.publish_id, "PUB-ORDER-223")
        self.assertEqual(receipt.record_id, "dr-notify-001")
        self.assertEqual(receipt.failure_id, "flt-notify-001")
        self.assertEqual(receipt.subscription_id, "sub-notify-001")
        self.assertEqual(receipt.original_queue_alias, "queue.notify.main")
        self.assertEqual(receipt.resolved_queue_alias, "queue.notify.main")
        self.assertEqual(receipt.target_queue, "q.notify.main")
        self.assertIsNotNone(receipt.broker_message_id)

        # 下游只收到一条消息，且就在通知分支队列上。
        broker = self.world.broker
        self.assertEqual(broker.sent_count, 1)
        sent = broker.sent[0]
        self.assertEqual(sent.destination, "q.notify.main")
        message = sent.message
        self.assertEqual(message.publish_id, "PUB-ORDER-223")
        self.assertEqual(message.topic, "order.created")
        self.assertEqual(message.payload["order_id"], "ORD-223")
        self.assertEqual(message.payload["amount_cents"], 12800)
        self.assertEqual(message.headers["x-broker-redelivery"], "1")
        self.assertEqual(message.headers["x-redelivery-request-id"], "REQ-FANOUT-001")
        self.assertEqual(message.headers["x-redelivery-receipt-id"], "RCPT-REQ-FANOUT-001")
        self.assertEqual(message.headers["x-source-record-id"], "dr-notify-001")
        self.assertEqual(message.headers["x-source-failure-id"], "flt-notify-001")
        self.assertEqual(message.headers["x-original-publish-id"], "PUB-ORDER-223")
        self.assertEqual(message.headers["x-subscription-id"], "sub-notify-001")
        self.assertEqual(message.headers["x-redelivery-cause"], "DOWNSTREAM_TIMEOUT")

        # 其他两条分支的下游队列零补发。
        self.assertEqual(broker.messages_for("q.risk.main"), [])
        self.assertEqual(broker.messages_for("q.settle.main"), [])

        # 其他分支仍按各自记录结算：风控保持 delivered，对账保持 failed。
        risk_record = self.scenario.record("risk")
        settle_record = self.scenario.record("settle")
        self.assertIs(risk_record.status, DeliveryStatus.DELIVERED)
        self.assertIs(settle_record.status, DeliveryStatus.FAILED)
        self.assertEqual(settle_record.failure.failure_id, "flt-settle-001")
        # 被选中的原失败记录作为审计快照也保持不变。
        self.assertIs(notify_record.status, DeliveryStatus.FAILED)

        # 回执可凭原请求查询。
        self.assertIs(self.service.query_receipt("REQ-FANOUT-001"), receipt)

    def test_the_other_failed_branch_can_be_redelivered_independently(self) -> None:
        first = self.service.redeliver(
            self.scenario.record("notify"),
            "sub-notify-001",
            make_request("REQ-FANOUT-N"),
        )
        second = self.service.redeliver(
            self.scenario.record("settle"),
            "sub-settle-001",
            make_request("REQ-FANOUT-S"),
        )
        self.assertTrue(first.ok, first.message)
        self.assertTrue(second.ok, second.message)

        broker = self.world.broker
        self.assertEqual(broker.sent_count, 2)
        self.assertEqual(len(broker.messages_for("q.notify.main")), 1)
        self.assertEqual(len(broker.messages_for("q.settle.main")), 1)
        self.assertEqual(broker.messages_for("q.risk.main"), [])

        request_ids = {receipt.request_id for receipt in self.world.receipts.list()}
        self.assertEqual(request_ids, {"REQ-FANOUT-N", "REQ-FANOUT-S"})


if __name__ == "__main__":
    unittest.main(verbosity=2)
