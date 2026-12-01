"""临时拒绝后按各地址自己的等待时点重新组批；结清地址退出后续尝试。"""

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
    FixedDelay,
    MessageBody,
    RelayScheduler,
    ScriptedDeliveryAdapter,
    permanent,
    result,
    success,
    temporary,
)


def a(name: str) -> str:
    return f"{name}@example.com"


class TestPerAddressWaitPointBatching(unittest.TestCase):
    def setUp(self):
        self.clock = FakeClock(0.0)
        self.recipients = [a("alpha"), a("beta"), a("gamma"), a("delta")]
        self.body = MessageBody("retry-body-identical")
        # R1: alpha 成功；beta 10s 后重试；gamma 25s 后重试；delta 永久拒绝
        # R2 (t=10): 只有 beta 到期 -> 成功
        # R3 (t=25): 只有 gamma 到期 -> 再次临时，建议 5s
        # R4 (t=30): 只有 gamma -> 成功
        self.adapter = ScriptedDeliveryAdapter([
            result(
                success(a("alpha")),
                temporary(a("beta"), retry_after=10.0),
                temporary(a("gamma"), retry_after=25.0),
                permanent(a("delta")),
            ),
            result(success(a("beta"))),
            result(temporary(a("gamma"), retry_after=5.0)),
            result(success(a("gamma"))),
        ])
        self.scheduler = RelayScheduler(
            self.adapter, clock=self.clock, retry_policy=FixedDelay(999.0)
        )
        self.submission = self.scheduler.submit(
            Envelope("relay@example.com", self.recipients),
            self.body,
            message_id="wait-points",
        )

    def test_batches_form_at_each_address_own_due_time(self):
        # 第 1 轮：四人同批
        first = self.scheduler.tick(self.submission)
        self.assertEqual(first.round_numbers, (1,))
        self.assertEqual(self.adapter.attempts[0].recipients, tuple(self.recipients))

        beta_view = self.submission.address_view(a("beta"))
        gamma_view = self.submission.address_view(a("gamma"))
        self.assertEqual(beta_view.state, AddressState.WAITING)
        self.assertEqual(beta_view.next_due_at, 10.0)
        self.assertEqual(gamma_view.next_due_at, 25.0)
        self.assertEqual(self.submission.address_view(a("delta")).state,
                         AddressState.PERMANENT_FAILED)
        self.assertTrue(self.submission.address_view(a("alpha")).settled)

        # t=0 立即再 tick：没有到期地址
        self.assertTrue(self.scheduler.tick(self.submission).idle)

        # t=9：beta 还差 1s，gamma 更早
        self.clock.advance(9.0)
        self.assertTrue(self.scheduler.tick(self.submission).idle)
        self.assertEqual(self.adapter.deliver_calls, 1)

        # t=10：beta 到期，单独成批（gamma 的 25s 时点未到）
        self.clock.advance(1.0)
        tick2 = self.scheduler.tick(self.submission)
        self.assertEqual(tick2.round_numbers, (2,))
        self.assertEqual(self.adapter.attempts[1].recipients, (a("beta"),))
        self.assertEqual(self.submission.address_view(a("beta")).state,
                         AddressState.SUCCEEDED)

        # t=24：gamma 仍未到期
        self.clock.advance(14.0)
        self.assertTrue(self.scheduler.tick(self.submission).idle)

        # t=25：gamma 单独成批，再次临时拒绝，按其回执 retry_after=5 排到 t=30
        self.clock.advance(1.0)
        tick3 = self.scheduler.tick(self.submission)
        self.assertEqual(tick3.round_numbers, (3,))
        self.assertEqual(self.adapter.attempts[2].recipients, (a("gamma"),))
        gamma = self.submission.address_view(a("gamma"))
        self.assertEqual(gamma.state, AddressState.WAITING)
        self.assertEqual(gamma.next_due_at, 30.0)
        self.assertEqual(gamma.attempt_count, 2)

        # t=29 不动；t=30 第 4 批只有 gamma，成功，整封信结清
        self.clock.advance(4.0)
        self.assertTrue(self.scheduler.tick(self.submission).idle)
        self.clock.advance(1.0)
        tick4 = self.scheduler.tick(self.submission)
        self.assertEqual(tick4.round_numbers, (4,))
        self.assertEqual(self.adapter.attempts[3].recipients, (a("gamma"),))
        self.assertTrue(self.submission.settled)

        # 批次序列精确反映“按等待时点重新组批”
        batch_sequence = [attempt.recipients for attempt in self.adapter.attempts]
        self.assertEqual(batch_sequence, [
            (a("alpha"), a("beta"), a("gamma"), a("delta")),
            (a("beta"),),
            (a("gamma"),),
            (a("gamma"),),
        ])

    def test_settled_addresses_never_return_to_later_batches(self):
        self.scheduler.tick(self.submission)
        for t in (9, 1, 14, 1, 4, 1):  # 推进到 30 并逐节拍驱动
            self.clock.advance(t)
            self.scheduler.tick(self.submission)
        self.assertTrue(self.submission.settled)
        for attempt in self.adapter.attempts[1:]:
            self.assertNotIn(a("alpha"), attempt.recipients, "成功地址必须退出后续尝试")
            self.assertNotIn(a("delta"), attempt.recipients, "永久拒绝地址必须退出后续尝试")

    def test_same_body_instance_passed_to_every_round(self):
        self.scheduler.tick(self.submission)
        for t in (10, 15, 5):
            self.clock.advance(t)
            self.scheduler.tick(self.submission)
        self.assertTrue(self.submission.settled)
        self.assertGreaterEqual(self.adapter.deliver_calls, 4)
        for attempt in self.adapter.attempts:
            self.assertIs(attempt.body, self.body)

    def test_policy_used_when_receipt_has_no_retry_after(self):
        """回执未给等待时点时，由注入的重试策略决定各地址等待点。"""
        clock = FakeClock(0.0)
        adapter = ScriptedDeliveryAdapter([
            result(temporary(a("x"), retry_after=None)),
            result(success(a("x"))),
        ])
        scheduler = RelayScheduler(adapter, clock=clock, retry_policy=FixedDelay(7.5))
        submission = scheduler.submit(
            Envelope("relay@example.com", [a("x")]),
            MessageBody("policy"),
            message_id="policy-delay",
        )
        scheduler.tick(submission)
        view = submission.address_view(a("x"))
        self.assertEqual(view.state, AddressState.WAITING)
        self.assertEqual(view.next_due_at, 7.5)
        clock.advance(7.4)
        self.assertTrue(scheduler.tick(submission).idle)
        clock.advance(0.1)
        scheduler.tick(submission)
        self.assertTrue(submission.settled)


if __name__ == "__main__":
    unittest.main(verbosity=2)
