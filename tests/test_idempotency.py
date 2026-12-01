"""返投受理回执的幂等性与“响应丢失后原请求可重试查询”。"""

from __future__ import annotations

import tempfile
import unittest
import sys
from pathlib import Path

# 兼容 discover / 单模块 dotted / 直接运行文件三种启动方式。
_TESTS_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(_TESTS_DIR))
sys.path.insert(0, str(_TESTS_DIR.parent))

from broker_redeliver import JsonReceiptStore, ReceiptStatus  # noqa: E402
from support import PROJECT_ROOT, TESTS_DIR, make_request, make_world  # noqa: E402


class IdempotentReceiptTests(unittest.TestCase):
    def test_same_request_id_retry_returns_same_receipt_without_duplicate_send(self) -> None:
        world = make_world()
        record = world.scenario.record("notify")
        request = make_request("REQ-IDEM-1")

        first = world.service.redeliver(record, "sub-notify-001", request)
        self.assertTrue(first.ok, first.message)
        first_receipt_id = first.receipt.receipt_id

        # 受理响应丢失：调用方先用原 request_id 查询回执。
        queried = world.service.query_receipt("REQ-IDEM-1")
        self.assertIsNotNone(queried)
        self.assertEqual(queried.receipt_id, first_receipt_id)
        self.assertEqual(queried.status, ReceiptStatus.DISPATCHED)
        self.assertEqual(queried.record_id, "dr-notify-001")

        # 用完全相同的请求重试：幂等短路，返回原回执。
        retry = world.service.redeliver(record, "sub-notify-001", request)
        self.assertTrue(retry.duplicate)
        self.assertEqual(retry.receipt.receipt_id, first_receipt_id)
        self.assertEqual(retry.status, ReceiptStatus.DISPATCHED)

        # 下游只发生一次发送，回执存储只有一张。
        self.assertEqual(world.broker.sent_count, 1)
        self.assertEqual(len(world.receipts.list()), 1)

    def test_distinct_request_ids_for_same_record_are_distinct_redeliveries(self) -> None:
        world = make_world()
        record = world.scenario.record("notify")

        first = world.service.redeliver(
            record, "sub-notify-001", make_request("REQ-IDEM-A")
        )
        second = world.service.redeliver(
            record, "sub-notify-001", make_request("REQ-IDEM-B")
        )
        self.assertTrue(first.ok and second.ok)
        self.assertFalse(second.duplicate)
        self.assertEqual(world.broker.sent_count, 2)
        self.assertEqual(len(world.receipts.list()), 2)

    def test_retry_after_subscription_revoked_still_returns_original_receipt(self) -> None:
        world = make_world()
        record = world.scenario.record("notify")
        request = make_request("REQ-IDEM-LOST")

        first = world.service.redeliver(record, "sub-notify-001", request)
        self.assertTrue(first.ok)
        receipt_id = first.receipt.receipt_id

        # 响应丢失期间订阅被撤销；原请求重试仍应返回受理时的原回执。
        world.subscriptions.revoke("sub-notify-001", at=world.clock.now())
        retry = world.service.redeliver(record, "sub-notify-001", request)
        self.assertTrue(retry.duplicate)
        self.assertEqual(retry.receipt.receipt_id, receipt_id)
        self.assertEqual(retry.receipt.status, ReceiptStatus.DISPATCHED)
        self.assertEqual(world.broker.sent_count, 1)


class PersistedReceiptRecoveryTests(unittest.TestCase):
    def test_receipt_and_broker_journal_survive_new_instance(self) -> None:
        # 所有临时数据放在工作区 tests/ 下的临时目录，用后自动清理。
        with tempfile.TemporaryDirectory(dir=str(TESTS_DIR)) as tmp_name:
            tmp_dir = Path(tmp_name)
            self.assertTrue(str(tmp_dir).startswith(str(PROJECT_ROOT)))
            receipts_file = tmp_dir / "receipts.json"
            journal_file = tmp_dir / "broker-journal.jsonl"

            # 实例一：受理并投递，随后“响应丢失/进程重启”。
            world_one = make_world(
                receipt_store=JsonReceiptStore(receipts_file),
                journal_path=journal_file,
            )
            first = world_one.service.redeliver(
                world_one.scenario.record("notify"),
                "sub-notify-001",
                make_request("REQ-FILE-1"),
            )
            self.assertTrue(first.ok, first.message)
            self.assertTrue(receipts_file.exists())

            # 实例二：用同一回执文件与同一发送日志重新装配（模拟重启）。
            world_two = make_world(
                receipt_store=JsonReceiptStore(receipts_file),
                journal_path=journal_file,
            )
            recovered = world_two.service.query_receipt("REQ-FILE-1")
            self.assertIsNotNone(recovered)
            self.assertEqual(recovered.request_id, "REQ-FILE-1")
            self.assertEqual(recovered.record_id, "dr-notify-001")
            self.assertEqual(recovered.failure_id, "flt-notify-001")
            self.assertEqual(recovered.subscription_id, "sub-notify-001")
            self.assertEqual(recovered.status, ReceiptStatus.DISPATCHED)

            # 原请求重试：命中持久化回执，第二个 Broker 实例不再发送。
            retry = world_two.service.redeliver(
                world_two.scenario.record("notify"),
                "sub-notify-001",
                make_request("REQ-FILE-1"),
            )
            self.assertTrue(retry.duplicate)
            self.assertEqual(retry.receipt.receipt_id, first.receipt.receipt_id)
            self.assertEqual(world_two.broker.sent_count, 0)

            # JSONL 日志中只有实例一的一条真实补发记录。
            journal_records = world_one.broker.journal_lines()
            self.assertEqual(len(journal_records), 1)
            logged = journal_records[0]
            self.assertEqual(logged["destination"], "q.notify.main")
            self.assertEqual(
                logged["message"]["headers"]["x-redelivery-request-id"], "REQ-FILE-1"
            )
            self.assertEqual(
                logged["message"]["headers"]["x-source-record-id"], "dr-notify-001"
            )


if __name__ == "__main__":
    unittest.main(verbosity=2)
