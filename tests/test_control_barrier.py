"""控制指令屏障：先冲掉前置状态，再按原顺序发指令。"""

import unittest

from device_bus import (
    ControlCommand,
    DeliveryBus,
    RecordingSink,
    StatusUpdate,
    VirtualClock,
)


class ControlBarrierTests(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = VirtualClock()
        self.sink = RecordingSink()
        self.bus = DeliveryBus(self.sink, clock=self.clock, coalesce_window=5.0)

    def test_command_flushes_pending_status_before_window_expiry(self) -> None:
        self.bus.publish(StatusUpdate("d1", value="a"))
        self.bus.publish(StatusUpdate("d1", value="b"))
        command = self.bus.publish(ControlCommand("d1", command="stop"))

        # t=2 远未到窗口截止 t=5，但指令把前置状态压到立即到期。
        self.clock.advance(2.0)
        released = self.bus.pump()

        self.assertEqual([r.kind for r in released], ["status", "command"])
        self.assertEqual(released[0].message.value, "b")  # 指令前最后一个状态
        self.assertIs(released[1].message, command)
        self.assertEqual(
            [m.seq for m in self.sink.released], [1, command.seq]
        )
        self.assertEqual(self.bus.pending_count("d1"), 0)

    def test_command_keeps_original_order_with_multiple_devices(self) -> None:
        s1 = self.bus.publish(StatusUpdate("d1", value="a"))
        cmd = self.bus.publish(ControlCommand("d1", command="stop"))
        # d2 的状态在 t=0 登记、t=5 自然到期；d1 的屏障在 t=2 提前释放。
        self.bus.publish(StatusUpdate("d2", value="x"))

        self.clock.advance(2.0)
        first = self.bus.pump()
        self.assertEqual(
            [(r.device_id, r.kind) for r in first],
            [("d1", "status"), ("d1", "command")],
        )

        self.clock.advance(3.0)  # t=5
        second = self.bus.pump()
        self.assertEqual([(r.device_id, r.kind) for r in second],
                         [("d2", "status")])

        self.assertEqual(
            [m.seq for m in self.sink.released],
            [s1.seq, cmd.seq, 2],
        )

    def test_command_with_no_pending_status_is_alone(self) -> None:
        cmd = self.bus.publish(ControlCommand("d9", command="ping"))
        released = self.bus.pump()  # 指令立即到期，无需推进时钟
        self.assertEqual(len(released), 1)
        self.assertEqual(released[0].kind, "command")
        self.assertIs(released[0].message, cmd)

    def test_two_consecutive_commands_both_preserve_order(self) -> None:
        c1 = self.bus.publish(ControlCommand("d1", command="one"))
        c2 = self.bus.publish(ControlCommand("d1", command="two"))
        released = self.bus.pump()
        self.assertEqual([r.message for r in released], [c1, c2])

    def test_last_status_before_command_is_retained(self) -> None:
        # 指令前上报多个状态，发出的必须是最后一个。
        for value in range(5):
            self.bus.publish(StatusUpdate("d1", value=value))
        self.bus.publish(ControlCommand("d1", command="halt"))
        self.bus.pump()

        status_msg = self.sink.released[0]
        self.assertEqual(status_msg.value, 4)
        self.assertIsInstance(self.sink.released[1], ControlCommand)


if __name__ == "__main__":
    unittest.main()
