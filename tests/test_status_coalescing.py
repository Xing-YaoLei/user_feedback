"""状态合并语义：窗口从首个待发状态起算，后来的更新只能替换值。"""

import unittest

from device_bus import DeliveryBus, RecordingSink, StatusUpdate, VirtualClock


class StatusCoalescingTests(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = VirtualClock()
        self.sink = RecordingSink()
        # 窗口 5：首个状态在 t=0 登记，则截止时刻固定为 t=5。
        self.bus = DeliveryBus(self.sink, clock=self.clock, coalesce_window=5.0)

    def test_window_starts_at_first_pending_status(self) -> None:
        first = self.bus.publish(StatusUpdate("d1", value="a"))
        self.assertEqual(self.bus.head_due_at("d1"), 5.0)

        # 窗口内推进时间并继续上报，截止时刻不应被延长。
        self.clock.advance(3.0)
        self.bus.publish(StatusUpdate("d1", value="b"))
        self.assertEqual(self.bus.head_due_at("d1"), 5.0)

        self.clock.advance(1.0)  # t=4，仍未到期
        self.assertEqual(self.bus.pump(), [])
        self.assertEqual(self.sink.released, [])

        self.clock.advance(1.0)  # t=5，窗口到期
        released = self.bus.pump()
        self.assertEqual(len(released), 1)
        self.assertEqual(released[0].at, 5.0)
        self.assertEqual(released[0].first_seq, first.seq)
        self.assertEqual(released[0].kind, "status")

    def test_later_updates_only_replace_value(self) -> None:
        self.bus.publish(StatusUpdate("d1", value="a"))
        self.bus.publish(StatusUpdate("d1", value="b"))
        last = self.bus.publish(StatusUpdate("d1", value="c"))

        self.clock.advance(5.0)
        self.bus.pump()

        self.assertEqual(len(self.sink.released), 1)
        sent = self.sink.released[0]
        self.assertIsInstance(sent, StatusUpdate)
        self.assertEqual(sent.value, "c")
        # 发出的是最后一条状态的身份（序号），但段的首序号被记录在案。
        self.assertEqual(sent.seq, last.seq)
        record = self.bus.release_log[0]
        self.assertEqual(record.first_seq, 0)
        self.assertEqual(record.seq, last.seq)

    def test_status_after_window_forms_new_group(self) -> None:
        self.bus.publish(StatusUpdate("d1", value="a"))
        self.clock.advance(5.0)
        self.bus.pump()  # 第一段发出

        # 窗口结束后再上报，应独立成段并以当前时刻重新起算窗口。
        self.clock.advance(2.0)  # t=7
        self.bus.publish(StatusUpdate("d1", value="b"))
        self.assertEqual(self.bus.head_due_at("d1"), 12.0)

        self.bus.publish(StatusUpdate("d1", value="c"))
        self.clock.advance(5.0)  # t=12
        self.bus.pump()
        self.assertEqual([m.value for m in self.sink.released], ["a", "c"])

    def test_coalescing_disabled_makes_each_status_standalone(self) -> None:
        self.bus.publish(StatusUpdate("d1", value="a"), coalesce=False)
        self.bus.publish(StatusUpdate("d1", value="b"), coalesce=False)
        self.assertEqual(self.bus.pending_count("d1"), 2)

        self.clock.advance(5.0)
        self.bus.pump()
        self.assertEqual([m.value for m in self.sink.released], ["a", "b"])

    def test_zero_window_releases_on_next_pump(self) -> None:
        bus = DeliveryBus(self.sink, clock=self.clock, coalesce_window=0.0)
        bus.publish(StatusUpdate("d1", value="a"))
        bus.publish(StatusUpdate("d1", value="b"))  # 同刻仍可合并
        released = bus.pump()
        self.assertEqual(len(released), 1)
        self.assertEqual(released[0].message.value, "b")


if __name__ == "__main__":
    unittest.main()
