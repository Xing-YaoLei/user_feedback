"""基础投递流：一轮全员成功、逐人混合结论、正文同一份、状态逐地址可读。"""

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
    MessageBody,
    RelayScheduler,
    RoundStatus,
    ScriptedDeliveryAdapter,
    permanent,
    result,
    success,
    temporary,
)

DOMAIN = "example.com"


def addr(name: str) -> str:
    return f"{name}@{DOMAIN}"


class TestAllSuccessOneRound(unittest.TestCase):
    def setUp(self):
        self.clock = FakeClock(1000.0)
        self.recipients = [addr("alice"), addr("bob"), addr("carol")]
        self.adapter = ScriptedDeliveryAdapter([result(*[success(a) for a in self.recipients])])
        self.scheduler = RelayScheduler(self.adapter, clock=self.clock)
        self.envelope = Envelope("relay@example.com", self.recipients)
        self.body = MessageBody("同一封正文\n第二行")
        self.submission = self.scheduler.submit(self.envelope, self.body, message_id="all-success")

    def test_single_round_settles_everyone(self):
        tick_result = self.scheduler.tick(self.submission)
        self.assertEqual(tick_result.rounds_dispatched, 1)
        self.assertEqual(tick_result.round_numbers, (1,))
        self.assertEqual(set(tick_result.settled_now), set(self.recipients))
        self.assertTrue(self.submission.settled)

        snapshot = self.submission.snapshot()
        self.assertEqual(snapshot.total, 3)
        self.assertEqual(snapshot.succeeded, 3)
        self.assertEqual(snapshot.permanent_failed, 0)
        self.assertEqual(snapshot.round_count, 1)
        self.assertEqual(snapshot.counts()["settled"], 1)

        for recipient in self.recipients:
            view = self.submission.address_view(recipient)
            self.assertTrue(view.settled)
            self.assertEqual(view.state, AddressState.SUCCEEDED)
            self.assertEqual(view.terminal_round_no, 1)
            self.assertEqual(view.code, 250)
            self.assertEqual(len(view.receipts), 1)
            self.assertEqual(view.receipts[0].round_no, 1)
            self.assertFalse(view.receipts[0].late)

    def test_adapter_receives_envelope_batch_and_shared_body(self):
        self.scheduler.tick(self.submission)
        self.assertEqual(self.adapter.deliver_calls, 1)
        attempt = self.adapter.attempts[0]
        self.assertEqual(attempt.message_id, "all-success")
        self.assertEqual(attempt.round_no, 1)
        self.assertEqual(attempt.sender, "relay@example.com")
        self.assertEqual(attempt.domain, DOMAIN)
        # 批次按信封顺序、同目的域多位收件人一次投出
        self.assertEqual(attempt.recipients, tuple(self.recipients))
        # 正文全程沿用同一个对象
        self.assertIs(attempt.body, self.body)
        self.assertEqual(attempt.body.content, b"\xe5\x90\x8c\xe4\xb8\x80\xe5\xb0\x81\xe6\xad\xa3\xe6\x96\x87\n\xe7\xac\xac\xe4\xba\x8c\xe8\xa1\x8c")
        self.assertEqual(attempt.dispatched_at, 1000.0)

    def test_tick_after_settlement_is_idle_and_no_more_calls(self):
        self.scheduler.tick(self.submission)
        again = self.scheduler.tick(self.submission)
        self.assertTrue(again.idle)
        self.assertEqual(self.adapter.deliver_calls, 1)

    def test_round_record_completed(self):
        self.scheduler.tick(self.submission)
        round_record = self.submission.round(1)
        self.assertEqual(round_record.status, RoundStatus.COMPLETED)
        self.assertEqual(len(round_record.receipts), 3)
        self.assertEqual(round_record.missing, set())


class TestMixedPerRecipientOutcomes(unittest.TestCase):
    def test_success_temp_permanent_in_one_round(self):
        clock = FakeClock(0.0)
        recipients = [addr("ok"), addr("maybe"), addr("gone")]
        adapter = ScriptedDeliveryAdapter([
            result(
                success(addr("ok"), code=250),
                temporary(addr("maybe"), code=451, retry_after=12.0),
                permanent(addr("gone"), code=550, detail="550 no such user"),
            )
        ])
        scheduler = RelayScheduler(adapter, clock=clock)
        submission = scheduler.submit(
            Envelope("relay@example.com", recipients),
            MessageBody("mixed"),
            message_id="mixed",
        )
        scheduler.tick(submission)

        ok = submission.address_view(addr("ok"))
        maybe = submission.address_view(addr("maybe"))
        gone = submission.address_view(addr("gone"))

        self.assertEqual(ok.state, AddressState.SUCCEEDED)
        self.assertTrue(ok.settled)
        self.assertEqual(ok.terminal_round_no, 1)

        self.assertEqual(gone.state, AddressState.PERMANENT_FAILED)
        self.assertTrue(gone.settled)
        self.assertEqual(gone.terminal_round_no, 1)
        self.assertEqual(gone.code, 550)

        self.assertEqual(maybe.state, AddressState.WAITING)
        self.assertFalse(maybe.settled)
        self.assertIsNone(maybe.terminal_round_no)
        self.assertEqual(maybe.next_due_at, 12.0)
        self.assertEqual(maybe.attempt_count, 1)

        self.assertFalse(submission.settled)
        snapshot = submission.snapshot()
        self.assertEqual((snapshot.succeeded, snapshot.permanent_failed, snapshot.waiting), (1, 1, 1))

        # 同一时刻再次 tick：临时地址未到等待时点，不产生新轮次
        idle = scheduler.tick(submission)
        self.assertTrue(idle.idle)
        self.assertEqual(adapter.deliver_calls, 1)

        # 事件流包含逐地址结清与等待记录
        kinds = [event.kind for event in submission.events]
        self.assertIn("address_settled", kinds)
        self.assertIn("address_waiting", kinds)
        self.assertNotIn("submission_settled", kinds)


if __name__ == "__main__":
    unittest.main(verbosity=2)
