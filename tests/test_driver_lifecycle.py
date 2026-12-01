"""自动驱动、一站式入口、资源回收与 ``python3 -m mailrelay`` 模块入口。"""

import os
import subprocess
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from mailrelay import (  # noqa: E402
    Envelope,
    FakeClock,
    MessageBody,
    RelayScheduler,
    RelayRunLimitError,
    ScriptedDeliveryAdapter,
    relay_message,
    result,
    success,
    temporary,
)


def a(name: str) -> str:
    return f"{name}@example.com"


class TestRunUntilSettled(unittest.TestCase):
    def test_auto_drive_advances_fake_clock_to_each_due_point(self):
        clock = FakeClock(0.0)
        recipients = [a("alpha"), a("beta")]
        adapter = ScriptedDeliveryAdapter([
            result(
                temporary(a("alpha"), retry_after=5.0),
                temporary(a("beta"), retry_after=8.0),
            ),
            result(success(a("alpha"))),
            result(success(a("beta"))),
        ])
        scheduler = RelayScheduler(adapter, clock=clock)
        submission = scheduler.submit(
            Envelope("relay@example.com", recipients),
            MessageBody("auto-drive"),
            message_id="auto-drive",
        )
        returned = scheduler.run_until_settled(submission)
        self.assertIs(returned, submission)
        self.assertTrue(submission.settled)
        # 时钟被依次快进到 5（alpha 到期）再到 8（beta 到期）
        self.assertEqual(clock.now(), 8.0)
        self.assertEqual(
            [attempt.recipients for attempt in adapter.attempts],
            [(a("alpha"), a("beta")), (a("alpha"),), (a("beta"),)],
        )
        self.assertEqual([attempt.round_no for attempt in adapter.attempts], [1, 2, 3])

    def test_max_ticks_guard_raises(self):
        clock = FakeClock(0.0)
        adapter = ScriptedDeliveryAdapter([
            result(temporary(a("x"), retry_after=1.0)) for _ in range(10)
        ])
        scheduler = RelayScheduler(adapter, clock=clock)
        submission = scheduler.submit(
            Envelope("relay@example.com", [a("x")]),
            MessageBody("limit"),
            message_id="tick-limit",
        )
        with self.assertRaises(RelayRunLimitError):
            scheduler.run_until_settled(submission, max_ticks=2)
        self.assertEqual(adapter.deliver_calls, 2)
        self.assertFalse(submission.settled)

    def test_relay_message_convenience_with_str_body(self):
        adapter = ScriptedDeliveryAdapter([
            result(success(a("one")), success(a("two")))
        ])
        submission = relay_message(
            Envelope("relay@example.com", [a("one"), a("two")]),
            "字符串正文也会被包装成同一份 MessageBody",
            adapter,
            message_id="convenience",
        )
        self.assertTrue(submission.settled)
        self.assertIsInstance(submission.body, MessageBody)
        self.assertEqual(submission.body.text(), "字符串正文也会被包装成同一份 MessageBody")
        self.assertIs(adapter.attempts[0].body, submission.body)


class TestLifecycle(unittest.TestCase):
    def test_context_manager_closes_adapter_once(self):
        adapter = ScriptedDeliveryAdapter([result(success(a("x")))])
        scheduler = RelayScheduler(adapter, clock=FakeClock(0.0))
        with scheduler as entered:
            self.assertIs(entered, scheduler)
            self.assertFalse(adapter.closed)
            submission = scheduler.submit(
                Envelope("relay@example.com", [a("x")]),
                MessageBody("lifecycle"),
                message_id="lifecycle",
            )
            scheduler.tick(submission)
            self.assertTrue(submission.settled)
        self.assertTrue(adapter.closed)
        # close 幂等
        scheduler.close()
        self.assertTrue(adapter.closed)

    def test_close_without_adapter_close_hook_is_safe(self):
        class BareAdapter:
            def deliver(self, attempt):
                return result(success(a("x")))

        scheduler = RelayScheduler(BareAdapter(), clock=FakeClock(0.0))  # type: ignore[arg-type]
        scheduler.close()  # 不应抛异常
        scheduler.close()

    def test_submit_after_close_rejected(self):
        scheduler = RelayScheduler(ScriptedDeliveryAdapter())
        scheduler.close()
        with self.assertRaises(Exception):
            scheduler.submit(Envelope("r@example.com", [a("x")]), MessageBody("x"))


class TestModuleEntry(unittest.TestCase):
    def test_python_m_mailrelay_demo_exits_zero_and_reports_settled(self):
        env = {
            **os.environ,
            "PYTHONPATH": ROOT,
            "PYTHONIOENCODING": "utf-8",
            "PYTHONDONTWRITEBYTECODE": "1",
        }
        proc = subprocess.run(
            [sys.executable, "-B", "-m", "mailrelay"],
            cwd=ROOT,
            env=env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=60,
        )
        self.assertEqual(proc.returncode, 0, msg=f"stderr:\n{proc.stderr}\nstdout:\n{proc.stdout}")
        self.assertIn("演示完成：本次提交的全部收件人均已结清", proc.stdout)
        self.assertIn("dave@example.com", proc.stdout)
        self.assertIn("第 1 轮", proc.stdout)
        self.assertIn("迟到补归档", proc.stdout)
        self.assertIn("每一轮拿到的都是同一个正文对象: True", proc.stdout)


if __name__ == "__main__":
    unittest.main(verbosity=2)
