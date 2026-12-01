"""一轮应答丢失与后到旧回执的归因（题面最核心的交错语义）。"""

import os
import sys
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
    RoundStatus,
    ScriptedDeliveryAdapter,
    ReceiptAddressMismatchError,
    UnknownRoundError,
    lost_round,
    result,
    success,
    temporary,
    permanent,
)


def a(name: str) -> str:
    return f"{name}@example.com"


class TestWholeRoundLost(unittest.TestCase):
    def test_all_addresses_requeued_and_redispatched(self):
        clock = FakeClock(0.0)
        recipients = [a("one"), a("two")]
        adapter = ScriptedDeliveryAdapter([
            lost_round("connection closed before responses"),
            result(success(a("one")), success(a("two"))),
        ])
        scheduler = RelayScheduler(adapter, clock=clock)
        submission = scheduler.submit(
            Envelope("relay@example.com", recipients),
            MessageBody("lost-all"),
            message_id="lost-all",
        )

        first = scheduler.tick(submission)
        self.assertEqual(first.lost_rounds, (1,))
        self.assertEqual(first.round_numbers, (1,))
        round_one = submission.round(1)
        self.assertEqual(round_one.status, RoundStatus.LOST)
        self.assertIn("connection closed", round_one.loss_reason or "")
        self.assertEqual(round_one.receipts, {})

        # 整轮丢失 => 本轮没有任何地址获得终态 => 全部立即重新排队
        for recipient in recipients:
            view = submission.address_view(recipient)
            self.assertEqual(view.state, AddressState.PENDING)
            self.assertEqual(view.next_due_at, 0.0)
            self.assertEqual(view.attempt_count, 1)

        # 同一时钟时点再次 tick：只组成新的一轮，名单与顺序不变
        second = scheduler.tick(submission)
        self.assertEqual(second.round_numbers, (2,))
        self.assertEqual(adapter.attempts[1].recipients, tuple(recipients))
        self.assertEqual(submission.round(2).status, RoundStatus.COMPLETED)
        self.assertTrue(submission.settled)
        self.assertEqual(adapter.deliver_calls, 2)

        kinds = [event.kind for event in submission.events]
        self.assertIn("round_lost", kinds)
        self.assertEqual(kinds.count("address_requeued"), 2)
        self.assertIn("submission_settled", kinds)

    def test_builtin_transport_timeout_is_also_round_loss(self):
        """适配器抛出内置 TimeoutError（真实 SMTP 超时的常见形态）同样按丢失恢复。"""
        clock = FakeClock(0.0)
        adapter = ScriptedDeliveryAdapter([
            TimeoutError("simulated SMTP response timeout"),
            result(success(a("one"))),
        ])
        scheduler = RelayScheduler(adapter, clock=clock)
        submission = scheduler.submit(
            Envelope("relay@example.com", [a("one")]),
            MessageBody("timeout"),
            message_id="timeout-loss",
        )
        first = scheduler.tick(submission)
        self.assertEqual(first.lost_rounds, (1,))
        self.assertEqual(submission.round(1).status, RoundStatus.LOST)
        self.assertEqual(submission.address_state(a("one")), AddressState.PENDING)
        scheduler.tick(submission)
        self.assertTrue(submission.settled)
        self.assertEqual(adapter.deliver_calls, 2)


class TestPartialLossAndLateAttribution(unittest.TestCase):
    """部分应答丢失 + 旧轮次回执迟到，且迟到发生在新一轮之后。"""

    def test_late_receipt_filed_to_original_round_and_drives_settlement(self):
        clock = FakeClock(0.0)
        recipients = [a("alice"), a("bob"), a("carol")]
        adapter = ScriptedDeliveryAdapter([
            # R1：alice 成功；bob 临时拒绝 10s；carol 无回执（部分丢失）
            result(
                success(a("alice")),
                temporary(a("bob"), retry_after=10.0),
            ),
            # R2（t=0，carol 立即重排）：carol 临时拒绝 20s
            result(temporary(a("carol"), retry_after=20.0)),
            # R3（t=10，bob 到期；carol 已被迟到回执结清而退出）
            result(success(a("bob"))),
        ])
        scheduler = RelayScheduler(adapter, clock=clock)
        submission = scheduler.submit(
            Envelope("relay@example.com", recipients),
            MessageBody("partial-late"),
            message_id="partial-late",
        )

        scheduler.tick(submission)  # R1
        r1 = submission.round(1)
        self.assertEqual(r1.status, RoundStatus.PARTIAL_LOSS)
        self.assertEqual(r1.missing, {a("carol")})
        self.assertEqual(submission.address_view(a("carol")).state, AddressState.PENDING)

        # carol 丢失后立即重新组批 R2
        scheduler.tick(submission)
        self.assertEqual(adapter.attempts[1].recipients, (a("carol"),))
        self.assertEqual(submission.address_view(a("carol")).state, AddressState.WAITING)

        # 时间到 t=1：R1 中 carol 的旧回执才迟到（成功）
        clock.advance(1.0)
        late = LateReceipt(
            message_id="partial-late",
            round_no=1,
            address=a("carol"),
            outcome=ReceiptOutcome.SUCCESS,
            code=250,
            detail="250 late response for attempt 1",
            issued_at=0.0,
        )
        recorded = scheduler.ingest_late_receipt(late)

        # 归因到原本的收件人与轮次
        self.assertTrue(recorded.late)
        self.assertEqual(recorded.round_no, 1)
        self.assertEqual(recorded.address, a("carol"))
        self.assertIs(submission.round(1).receipts[a("carol")], recorded)

        # 新轮次 R2 的记录不被旧回执污染：carol 在 R2 的临时回执仍属于 R2
        r2_carol = submission.round(2).receipts[a("carol")]
        self.assertEqual(r2_carol.round_no, 2)
        self.assertEqual(r2_carol.outcome, ReceiptOutcome.TEMPORARY_FAILURE)
        self.assertFalse(r2_carol.late)

        # 地址当前状态由迟到的 R1 成功回执结清，结清轮次记为 1
        carol_view = submission.address_view(a("carol"))
        self.assertEqual(carol_view.state, AddressState.SUCCEEDED)
        self.assertEqual(carol_view.terminal_round_no, 1)
        # 时间线按轮次排序：R2 先归档（到达早），R1 迟到后归档，但视图按轮次排列
        self.assertEqual([r.round_no for r in carol_view.receipts], [1, 2])
        self.assertEqual([r.late for r in carol_view.receipts], [True, False])

        event_kinds = [e.kind for e in submission.events]
        self.assertIn("late_receipt_filed", event_kinds)
        filed_event = next(e for e in submission.events if e.kind == "late_receipt_filed")
        self.assertEqual(filed_event.round_no, 1)
        self.assertEqual(filed_event.address, a("carol"))

        # t=10：只有 bob 到期；carol 已结清，不得进入 R3
        clock.advance(9.0)
        tick3 = scheduler.tick(submission)
        self.assertEqual(tick3.round_numbers, (3,))
        self.assertEqual(adapter.attempts[2].recipients, (a("bob"),))
        self.assertTrue(submission.settled)
        self.assertEqual(submission.address_view(a("bob")).terminal_round_no, 3)

        # 任何后续批次都不再包含 carol
        for attempt in adapter.attempts[2:]:
            self.assertNotIn(a("carol"), attempt.recipients)

    def test_late_terminal_receipt_before_redispatch_removes_address_from_batch(self):
        """迟到终态在重新组批前到达：该地址直接结清，下一批根本不带它。"""
        clock = FakeClock(0.0)
        recipients = [a("alice"), a("bob"), a("carol")]
        adapter = ScriptedDeliveryAdapter([
            result(success(a("alice")), temporary(a("bob"), retry_after=10.0)),
            result(success(a("bob"))),
        ])
        scheduler = RelayScheduler(adapter, clock=clock)
        submission = scheduler.submit(
            Envelope("relay@example.com", recipients),
            MessageBody("late-before-redispatch"),
            message_id="late-before",
        )
        scheduler.tick(submission)  # R1：carol 缺失

        # carol 的 R1 永久拒绝回执在 R2 组批之前迟到
        scheduler.ingest_late_receipt(LateReceipt(
            message_id="late-before", round_no=1, address=a("carol"),
            outcome=ReceiptOutcome.PERMANENT_FAILURE, code=550,
            detail="550 late bounce for attempt 1",
        ))
        carol = submission.address_view(a("carol"))
        self.assertEqual(carol.state, AddressState.PERMANENT_FAILED)
        self.assertEqual(carol.terminal_round_no, 1)

        # 推进到 bob 的等待时点并 tick：R2 只有 bob
        clock.advance(10.0)
        scheduler.tick(submission)
        self.assertEqual(adapter.deliver_calls, 2)
        self.assertEqual(adapter.attempts[1].recipients, (a("bob"),))
        all_batched = [addr for attempt in adapter.attempts for addr in attempt.recipients]
        self.assertEqual(all_batched.count(a("carol")), 1)  # 只出现在丢失的 R1
        self.assertTrue(submission.settled)

    def test_late_receipt_after_later_settlement_is_filed_but_keeps_terminal_state(self):
        """地址已被更晚轮次结清时，旧回执仍归原轮次，但终态单调不重开。"""
        clock = FakeClock(0.0)
        adapter = ScriptedDeliveryAdapter([
            lost_round("whole round lost"),
            result(success(a("carol"))),
        ])
        scheduler = RelayScheduler(adapter, clock=clock)
        submission = scheduler.submit(
            Envelope("relay@example.com", [a("carol")]),
            MessageBody("superseded"),
            message_id="superseded",
        )
        scheduler.tick(submission)  # R1 整轮丢失
        scheduler.tick(submission)  # R2 成功，carol 结清于 R2
        self.assertEqual(submission.address_view(a("carol")).terminal_round_no, 2)

        recorded = scheduler.ingest_late_receipt(LateReceipt(
            message_id="superseded", round_no=1, address=a("carol"),
            outcome=ReceiptOutcome.PERMANENT_FAILURE, code=550,
        ))
        self.assertTrue(recorded.late)
        self.assertEqual(recorded.round_no, 1)

        view = submission.address_view(a("carol"))
        # 有效终态仍以先结清的 R2 成功为准
        self.assertEqual(view.state, AddressState.SUCCEEDED)
        self.assertEqual(view.terminal_round_no, 2)
        # 旧轮次证据完整保留在 R1 记录中
        r1_receipt = submission.round(1).receipts[a("carol")]
        self.assertEqual(r1_receipt.outcome, ReceiptOutcome.PERMANENT_FAILURE)
        self.assertEqual(r1_receipt.round_no, 1)
        self.assertTrue(r1_receipt.late)
        self.assertIn("late_receipt_superseded", [e.kind for e in submission.events])
        self.assertEqual(adapter.deliver_calls, 2)  # 没有因迟到回执再发新轮次


class TestLateInboxPattern(unittest.TestCase):
    """适配器侧维护迟到回执队列、由驱动方排空后交给调度器归档的模式。"""

    def test_adapter_late_inbox_drain_and_ingest(self):
        clock = FakeClock(0.0)
        recipients = [a("dave")]
        adapter = ScriptedDeliveryAdapter([lost_round("round lost, receipt queued later")])
        scheduler = RelayScheduler(adapter, clock=clock)
        submission = scheduler.submit(
            Envelope("relay@example.com", recipients),
            MessageBody("inbox-pattern"),
            message_id="inbox-pattern",
        )
        scheduler.tick(submission)  # R1 整轮丢失
        self.assertEqual(submission.round(1).status, RoundStatus.LOST)

        # 模拟投递接口稍后从远端拿到旧轮次回执，放入自己的迟到队列
        adapter.queue_late(LateReceipt(
            message_id="inbox-pattern", round_no=1, address=a("dave"),
            outcome=ReceiptOutcome.SUCCESS, code=250,
        ))
        drained = adapter.drain_late()
        self.assertEqual(len(drained), 1)
        for late in drained:
            scheduler.ingest_late_receipt(late)

        self.assertTrue(submission.settled)
        recorded = submission.round(1).receipts[a("dave")]
        self.assertEqual(recorded.round_no, 1)
        self.assertTrue(recorded.late)
        self.assertEqual(adapter.drain_late(), [])


    def test_late_temporary_receipt_reschedules_by_its_own_wait_point(self):
        """迟到的旧轮次临时拒绝：按该回执自己的 retry_after 排期，而非立即重发。"""
        clock = FakeClock(0.0)
        adapter = ScriptedDeliveryAdapter([
            lost_round("R1 whole loss"),
            result(success(a("dave"))),
        ])
        scheduler = RelayScheduler(adapter, clock=clock)
        submission = scheduler.submit(
            Envelope("relay@example.com", [a("dave")]),
            MessageBody("late-temp"),
            message_id="late-temp",
        )
        scheduler.tick(submission)  # R1 丢失，dave 重新排队（PENDING，due t=0）

        clock.advance(2.0)  # 归档时刻已是 t=2
        scheduler.ingest_late_receipt(LateReceipt(
            message_id="late-temp", round_no=1, address=a("dave"),
            outcome=ReceiptOutcome.TEMPORARY_FAILURE, code=451,
            retry_after=5.0, issued_at=0.0,  # 回执产生于 t=0，建议 5s
        ))
        view = submission.address_view(a("dave"))
        self.assertEqual(view.state, AddressState.WAITING)
        self.assertIsNone(view.terminal_round_no)
        # 等待时点以回执产生时点 + retry_after 计算 = t=5（不被归档时刻 t=2 推迟）
        self.assertEqual(view.next_due_at, 5.0)
        self.assertEqual(submission.round(1).receipts[a("dave")].outcome,
                         ReceiptOutcome.TEMPORARY_FAILURE)

        clock.advance(2.0)  # t=4：未到 t=5
        self.assertTrue(scheduler.tick(submission).idle)
        self.assertEqual(adapter.deliver_calls, 1)

        clock.advance(1.0)  # t=5：R2 发出并成功
        scheduler.tick(submission)
        self.assertTrue(submission.settled)
        self.assertEqual(adapter.attempts[1].recipients, (a("dave"),))
        self.assertEqual(submission.address_view(a("dave")).terminal_round_no, 2)


class TestLateReceiptValidationAndIdempotency(unittest.TestCase):
    def _setup_lost_round(self):
        clock = FakeClock(0.0)
        adapter = ScriptedDeliveryAdapter([lost_round()])
        scheduler = RelayScheduler(adapter, clock=clock)
        submission = scheduler.submit(
            Envelope("relay@example.com", [a("x"), a("y")]),
            MessageBody("validation"),
            message_id="late-validation",
        )
        scheduler.tick(submission)  # R1 丢失
        return scheduler, submission

    def test_unknown_round_rejected(self):
        scheduler, submission = self._setup_lost_round()
        with self.assertRaises(UnknownRoundError):
            scheduler.ingest_late_receipt(LateReceipt(
                "late-validation", 99, a("x"), "success"))

    def test_address_not_in_round_rejected(self):
        scheduler, _ = self._setup_lost_round()
        with self.assertRaises(ReceiptAddressMismatchError):
            scheduler.ingest_late_receipt(LateReceipt(
                "late-validation", 1, a("intruder"), "success"))

    def test_unknown_message_routed_by_scheduler_rejected(self):
        scheduler, _ = self._setup_lost_round()
        with self.assertRaises(UnknownRoundError):
            scheduler.ingest_late_receipt(LateReceipt(
                "does-not-exist", 1, a("x"), "success"))

    def test_duplicate_late_receipt_is_idempotent(self):
        scheduler, submission = self._setup_lost_round()
        late = LateReceipt("late-validation", 1, a("x"), "success", code=250)
        first = scheduler.ingest_late_receipt(late)
        second = scheduler.ingest_late_receipt(late)
        self.assertIs(first, second)
        self.assertEqual(len(submission.round(1).receipts), 1)
        duplicate_events = [e for e in submission.events if e.kind == "late_receipt_duplicate"]
        self.assertEqual(len(duplicate_events), 1)
        # 第一次已使 x 结清；重复不改变状态
        self.assertEqual(submission.address_state(a("x")), AddressState.SUCCEEDED)
        self.assertEqual(submission.address_view(a("x")).terminal_round_no, 1)

    def test_late_receipt_routed_to_the_right_submission(self):
        clock = FakeClock(0.0)
        adapter = ScriptedDeliveryAdapter([lost_round(), lost_round()])
        scheduler = RelayScheduler(adapter, clock=clock)
        first = scheduler.submit(
            Envelope("relay@example.com", [a("x")]),
            MessageBody("m1-body"), message_id="m1",
        )
        second = scheduler.submit(
            Envelope("relay@example.com", [a("y")]),
            MessageBody("m2-body"), message_id="m2",
        )
        scheduler.tick(first)   # 消费第 1 条丢失规则
        scheduler.tick(second)  # 消费第 2 条丢失规则

        scheduler.ingest_late_receipt(LateReceipt("m2", 1, a("y"), "success", code=250))
        self.assertTrue(second.settled)
        self.assertFalse(first.settled)
        self.assertEqual(second.round(1).receipts[a("y")].round_no, 1)
        self.assertEqual(first.rounds[0].receipts, {})
        # 两个提交各自的轮次携带各自唯一的正文实例
        self.assertIs(adapter.attempts[0].body, first.body)
        self.assertIs(adapter.attempts[1].body, second.body)
        self.assertNotEqual(first.body.content, second.body.content)


class TestAdapterContractEnforcement(unittest.TestCase):
    def test_duck_typed_custom_adapter_is_supported(self):
        class CustomAdapter:
            def __init__(self):
                self.attempts = []
                self.closed = False

            def deliver(self, attempt):
                self.attempts.append(attempt)
                return result(*[success(addr) for addr in attempt.recipients])

            def close(self):
                self.closed = True

        adapter = CustomAdapter()
        with RelayScheduler(adapter, clock=FakeClock(0.0)) as scheduler:
            submission = scheduler.submit(
                Envelope("relay@example.com", [a("p"), a("q")]),
                MessageBody("custom"),
                message_id="custom-adapter",
            )
            scheduler.tick(submission)
            self.assertTrue(submission.settled)
        self.assertEqual(len(adapter.attempts), 1)
        self.assertTrue(adapter.closed)

    def test_receipt_for_address_outside_batch_is_protocol_error(self):
        adapter = ScriptedDeliveryAdapter([result(success(a("intruder")))])
        scheduler = RelayScheduler(adapter, clock=FakeClock(0.0))
        submission = scheduler.submit(
            Envelope("relay@example.com", [a("x")]),
            MessageBody("bad"),
            message_id="bad-receipt",
        )
        with self.assertRaises(Exception):
            scheduler.tick(submission)

    def test_duplicate_receipts_in_one_round_are_protocol_error(self):
        adapter = ScriptedDeliveryAdapter([
            result(success(a("x")), success(a("x")))
        ])
        scheduler = RelayScheduler(adapter, clock=FakeClock(0.0))
        submission = scheduler.submit(
            Envelope("relay@example.com", [a("x")]),
            MessageBody("dup"),
            message_id="dup-receipt",
        )
        with self.assertRaises(Exception):
            scheduler.tick(submission)

    def test_non_result_return_is_protocol_error(self):
        class WeirdAdapter:
            def deliver(self, attempt):
                return ["not", "a", "result"]

        scheduler = RelayScheduler(WeirdAdapter(), clock=FakeClock(0.0))  # type: ignore[arg-type]
        submission = scheduler.submit(
            Envelope("relay@example.com", [a("x")]),
            MessageBody("weird"),
            message_id="weird",
        )
        with self.assertRaises(Exception):
            scheduler.tick(submission)


if __name__ == "__main__":
    unittest.main(verbosity=2)
