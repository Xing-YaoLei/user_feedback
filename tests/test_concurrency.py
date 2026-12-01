"""并发交错测试：多个线程同时归档不同/相同的迟到旧回执。

全部使用线程屏障制造最大竞争，不依赖真实睡眠，保证可重复。
"""

import os
import sys
import threading
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from mailrelay import (  # noqa: E402
    AddressState,
    Envelope,
    FakeClock,
    LateReceipt,
    MessageBody,
    RelayScheduler,
    ReceiptOutcome,
    ScriptedDeliveryAdapter,
    lost_round,
)


def a(index: int) -> str:
    return f"user{index}@example.com"


class TestConcurrentLateIngestion(unittest.TestCase):
    def _lost_submission(self, count: int):
        clock = FakeClock(0.0)
        recipients = [a(i) for i in range(count)]
        adapter = ScriptedDeliveryAdapter([lost_round("concurrent scenario")])
        scheduler = RelayScheduler(adapter, clock=clock)
        submission = scheduler.submit(
            Envelope("relay@example.com", recipients),
            MessageBody("concurrent"),
            message_id="concurrent-late",
        )
        scheduler.tick(submission)  # 第 1 轮整轮丢失，所有地址重新排队
        return scheduler, submission, recipients

    def test_concurrent_distinct_late_receipts_all_attributed_and_settled(self):
        count = 16
        scheduler, submission, recipients = self._lost_submission(count)
        barrier = threading.Barrier(count)
        errors: list[BaseException] = []

        def worker(index: int) -> None:
            try:
                barrier.wait(timeout=10)
                scheduler.ingest_late_receipt(LateReceipt(
                    message_id="concurrent-late",
                    round_no=1,
                    address=recipients[index],
                    outcome=ReceiptOutcome.SUCCESS,
                    code=250,
                ))
            except BaseException as exc:  # noqa: BLE001 - 收集到主线程断言
                errors.append(exc)

        threads = [threading.Thread(target=worker, args=(i,), name=f"late-{i}") for i in range(count)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=15)
            self.assertFalse(thread.is_alive(), f"{thread.name} 未在超时内结束")

        self.assertEqual(errors, [])
        self.assertTrue(submission.settled)
        self.assertEqual(len(submission.round(1).receipts), count)
        for index, address in enumerate(recipients):
            view = submission.address_view(address)
            self.assertEqual(view.state, AddressState.SUCCEEDED, msg=address)
            self.assertEqual(view.terminal_round_no, 1)
            recorded = submission.round(1).receipts[address]
            self.assertEqual(recorded.round_no, 1)
            self.assertTrue(recorded.late)
        # 所有迟到回执在并发下到达后，调度器没有再发出任何新轮次
        self.assertEqual(scheduler.adapter.deliver_calls, 1)

    def test_concurrent_duplicate_same_late_receipt_is_single_record(self):
        scheduler, submission, recipients = self._lost_submission(1)
        address = recipients[0]
        late = LateReceipt(
            message_id="concurrent-late", round_no=1, address=address,
            outcome=ReceiptOutcome.SUCCESS, code=250,
        )
        thread_count = 8
        barrier = threading.Barrier(thread_count)
        results: list[object] = []
        errors: list[BaseException] = []
        results_lock = threading.Lock()

        def worker() -> None:
            try:
                barrier.wait(timeout=10)
                recorded = scheduler.ingest_late_receipt(late)
                with results_lock:
                    results.append(recorded)
            except BaseException as exc:  # noqa: BLE001
                errors.append(exc)

        threads = [threading.Thread(target=worker) for _ in range(thread_count)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=15)

        self.assertEqual(errors, [])
        self.assertEqual(len(results), thread_count)
        # 幂等：所有线程拿到同一条归档记录
        self.assertTrue(all(result is results[0] for result in results))
        self.assertEqual(len(submission.round(1).receipts), 1)
        self.assertEqual(submission.address_state(address), AddressState.SUCCEEDED)
        self.assertEqual(scheduler.adapter.deliver_calls, 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
