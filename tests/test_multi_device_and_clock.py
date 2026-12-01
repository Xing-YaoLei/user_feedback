"""多设备并行推进、同刻排序与时钟行为。"""

import unittest

from device_bus import (
    ControlCommand,
    DeliveryBus,
    RecordingSink,
    StatusUpdate,
    SystemClock,
    VirtualClock,
)


class MultiDeviceTests(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = VirtualClock()
        self.sink = RecordingSink()
        self.bus = DeliveryBus(self.sink, clock=self.clock, coalesce_window=5.0)

    def test_devices_advance_on_their_own_timelines(self) -> None:
        # d1 在 t=0 登记；d2 在 t=3 登记，各自窗口独立起算。
        self.bus.publish(StatusUpdate("d1", value="a"))
        self.clock.advance(3.0)
        self.bus.publish(StatusUpdate("d2", value="x"))

        self.clock.advance(2.0)  # t=5：仅 d1 到期
        first = self.bus.pump()
        self.assertEqual([r.device_id for r in first], ["d1"])
        self.assertEqual(first[0].at, 5.0)

        self.clock.advance(3.0)  # t=8：d2 到期
        second = self.bus.pump()
        self.assertEqual([r.device_id for r in second], ["d2"])
        self.assertEqual(second[0].at, 8.0)

    def test_one_device_blocked_does_not_block_others(self) -> None:
        self.bus.publish(StatusUpdate("d1", value="a"))
        self.bus.publish(StatusUpdate("d2", value="x"))
        self.clock.advance(5.0)

        # 让出口只拒绝 d1：d2 的到期段必须照常释放。
        self.sink.reject_predicate = lambda msg: msg.device_id == "d1"
        released = self.bus.pump()
        self.assertEqual(len(released), 1)
        self.assertEqual(released[0].device_id, "d2")
        self.assertEqual(self.bus.pending_count("d1"), 1)
        self.assertEqual(self.bus.pending_count("d2"), 0)

    def test_same_due_time_orders_by_enqueue_sequence(self) -> None:
        # 两台设备同刻登记、同刻到期，按全局入队序号确定释放顺序。
        s1 = self.bus.publish(StatusUpdate("d1", value="a"))
        s2 = self.bus.publish(StatusUpdate("d2", value="x"))
        self.clock.advance(5.0)
        released = self.bus.pump()
        self.assertEqual([r.seq for r in released], [s1.seq, s2.seq])

    def test_command_flush_order_against_natural_expiry(self) -> None:
        # d2 自然到期时刻 t=5；d1 的指令在 t=2 把状态提前冲出。
        self.bus.publish(StatusUpdate("d2", value="x"))
        self.bus.publish(StatusUpdate("d1", value="a"))
        self.bus.publish(ControlCommand("d1", command="stop"))

        self.clock.advance(2.0)
        released = self.bus.pump()
        self.assertEqual(
            [(r.device_id, r.kind) for r in released],
            [("d1", "status"), ("d1", "command")],
        )

        self.clock.advance(3.0)
        released = self.bus.pump()
        self.assertEqual([(r.device_id, r.kind) for r in released],
                         [("d2", "status")])

    def test_release_log_is_complete_audit_trail(self) -> None:
        self.bus.publish(StatusUpdate("d1", value="a"))
        self.bus.publish(ControlCommand("d1", command="stop"))
        self.bus.publish(StatusUpdate("d2", value="x"))
        self.clock.advance(5.0)
        self.bus.pump()

        log = self.bus.release_log
        self.assertEqual(
            [(r.at, r.device_id, r.kind) for r in log],
            [
                (5.0, "d1", "status"),
                (5.0, "d1", "command"),
                (5.0, "d2", "status"),
            ],
        )
        # 日志与出口实际收到的内容完全一致。
        self.assertEqual([r.message for r in log], list(self.sink.released))


class ClockTests(unittest.TestCase):
    def test_virtual_clock_advances_explicitly(self) -> None:
        clock = VirtualClock(start=1.0)
        self.assertEqual(clock.now(), 1.0)
        self.assertEqual(clock.advance(2.5), 3.5)
        self.assertEqual(clock.now(), 3.5)

    def test_virtual_clock_rejects_negative_advance_and_start(self) -> None:
        with self.assertRaises(ValueError):
            VirtualClock(start=-1.0)
        clock = VirtualClock()
        with self.assertRaises(ValueError):
            clock.advance(-0.1)

    def test_system_clock_is_monotonic_and_positive(self) -> None:
        clock = SystemClock()
        t1 = clock.now()
        t2 = clock.now()
        self.assertIsInstance(t1, float)
        self.assertLessEqual(t1, t2)

    def test_bus_defaults_to_virtual_clock(self) -> None:
        bus = DeliveryBus(RecordingSink(), coalesce_window=1.0)
        self.assertIsInstance(bus.clock, VirtualClock)
        self.assertEqual(bus.clock.now(), 0.0)

    def test_advance_helpers_and_invalid_window(self) -> None:
        with self.assertRaises(ValueError):
            DeliveryBus(RecordingSink(), coalesce_window=-0.01)

        clock = VirtualClock()
        bus = DeliveryBus(RecordingSink(), clock=clock, coalesce_window=2.0)
        bus.publish(StatusUpdate("d1", value="a"))
        released = bus.advance(2.0)
        self.assertEqual(len(released), 1)
        self.assertEqual(clock.now(), 2.0)

        # 真实时钟不支持显式快进。
        real_bus = DeliveryBus(RecordingSink(), clock=SystemClock())
        with self.assertRaises(TypeError):
            real_bus.advance(1.0)
        # advance(0) 在真实时钟上退化为一次 pump，不抛错。
        self.assertEqual(real_bus.advance(0.0), [])


class BusGuardTests(unittest.TestCase):
    def test_unknown_message_type_rejected(self) -> None:
        bus = DeliveryBus(RecordingSink(), clock=VirtualClock())

        class FakeMessage:
            device_id = "d1"
            seq = -1

        with self.assertRaises(TypeError):
            bus.publish(FakeMessage())  # type: ignore[arg-type]


if __name__ == "__main__":
    unittest.main()
