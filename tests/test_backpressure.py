"""订阅背压：没真正发出的段保留队头，指令后的状态单独累积。"""

import unittest

from device_bus import (
    ControlCommand,
    DeliveryBus,
    RecordingSink,
    StatusUpdate,
    VirtualClock,
)


class BackpressureTests(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = VirtualClock()
        self.sink = RecordingSink()
        self.bus = DeliveryBus(self.sink, clock=self.clock, coalesce_window=5.0)

    def test_backpressure_keeps_head_and_retries_on_next_pump(self) -> None:
        update = self.bus.publish(StatusUpdate("d1", value="a"))
        self.clock.advance(5.0)

        self.sink.backpressured = True
        self.assertEqual(self.bus.pump(), [])
        self.assertEqual(self.sink.released, [])
        # 消息原样保留，到期时刻不变。
        self.assertEqual(self.bus.pending_count("d1"), 1)
        self.assertEqual(self.bus.head_due_at("d1"), 5.0)

        self.sink.backpressured = False
        released = self.bus.pump()
        self.assertEqual(len(released), 1)
        self.assertIs(released[0].message, update)

    def test_status_after_command_accumulates_in_new_group_under_backpressure(
        self,
    ) -> None:
        self.bus.publish(StatusUpdate("d1", value="a"))
        self.bus.publish(StatusUpdate("d1", value="b"))
        command = self.bus.publish(ControlCommand("d1", command="stop"))

        # 背压导致屏障前的状态发不出去。
        self.sink.backpressured = True
        self.bus.pump()
        self.assertEqual(self.bus.pending_count("d1"), 2)

        # 指令后的状态继续上报：必须进入独立的新段，只在段内合并。
        self.bus.publish(StatusUpdate("d1", value="c"))
        self.bus.publish(StatusUpdate("d1", value="d"))
        self.assertEqual(self.bus.pending_count("d1"), 3)

        # 恢复后顺序应为：指令前最后状态 -> 指令 -> 指令后最后状态。
        self.sink.backpressured = False
        self.bus.pump()
        self.assertEqual(len(self.sink.released), 2)  # 新段窗口 t=10 未到
        self.assertEqual(self.sink.released[0].value, "b")
        self.assertIs(self.sink.released[1], command)

        self.clock.advance(5.0)  # 走到 t=10，新段到期
        self.bus.pump()
        self.assertEqual(len(self.sink.released), 3)
        self.assertEqual(self.sink.released[2].value, "d")
        # 指令前后两个状态段的身份彼此独立，没有跨指令合并。
        self.assertNotEqual(
            self.bus.release_log[0].first_seq,
            self.bus.release_log[2].first_seq,
        )

    def test_replacements_while_blocked_stay_in_same_group(self) -> None:
        first = self.bus.publish(StatusUpdate("d1", value="a"))
        self.clock.advance(5.0)
        self.sink.backpressured = True
        self.bus.pump()  # 发不出去

        # 队头仍是同一个状态段：后续上报只替换值，不新增段。
        self.bus.publish(StatusUpdate("d1", value="b"))
        self.bus.publish(StatusUpdate("d1", value="c"))
        self.assertEqual(self.bus.pending_count("d1"), 1)

        self.sink.backpressured = False
        self.bus.pump()
        self.assertEqual(len(self.sink.released), 1)
        self.assertEqual(self.sink.released[0].value, "c")
        self.assertEqual(self.bus.release_log[0].first_seq, first.seq)

    def test_command_arriving_while_blocked_waits_behind_head(self) -> None:
        self.bus.publish(StatusUpdate("d1", value="a"))
        self.clock.advance(5.0)
        self.sink.backpressured = True
        self.bus.pump()

        command = self.bus.publish(ControlCommand("d1", command="stop"))
        self.assertEqual(self.bus.pending_count("d1"), 2)

        self.sink.backpressured = False
        released = self.bus.pump()
        self.assertEqual([r.kind for r in released], ["status", "command"])
        self.assertIs(released[1].message, command)

    def test_selective_reject_predicate(self) -> None:
        # 只拒绝指令，状态应能照常发出且指令保留待重试。
        sink = RecordingSink(
            reject_predicate=lambda msg: isinstance(msg, ControlCommand)
        )
        bus = DeliveryBus(sink, clock=self.clock, coalesce_window=5.0)
        bus.publish(StatusUpdate("d1", value="a"))
        bus.publish(ControlCommand("d1", command="stop"))

        released = bus.pump()
        self.assertEqual([r.kind for r in released], ["status"])
        self.assertEqual(bus.pending_count("d1"), 1)
        self.assertIsInstance(
            bus._queues["d1"][0].command, ControlCommand  # 指令仍在队头
        )


    def test_skipping_blocked_device_keeps_global_order(self) -> None:
        # 回归：d1 背压被跳过时，d1 后续段不能越过未发出的队头，也不能
        # 插到其他设备前面；其他设备按全局 (到期时刻, 入队序号) 总序照常释放。
        self.bus.publish(StatusUpdate("d1", value="a"))  # seq0  被指令压到 due=0
        self.bus.publish(ControlCommand("d1", command="c"))  # seq1  due=0
        self.bus.publish(StatusUpdate("d2", value="x"))  # seq2  due=5
        self.clock.advance(5.0)

        # 只让 d1 的状态段被拒，其余放行。
        self.sink.reject_predicate = (
            lambda msg: msg.device_id == "d1"
            and isinstance(msg, StatusUpdate)
        )
        released = self.bus.pump()

        # d1 状态被跳过，指令在设备内排在状态之后同样不能发出；
        # d2 不受影响，按自己的时点正常释放。
        self.assertEqual(
            [(r.device_id, r.kind) for r in released],
            [("d2", "status")],
        )
        self.assertEqual(self.bus.pending_count("d1"), 2)
        self.assertEqual(self.bus.pending_count("d2"), 0)

        # 解除拒绝后，被保留的状态段与指令在下次 pump 按原顺序发出。
        self.sink.reject_predicate = None
        released = self.bus.pump()
        self.assertEqual(
            [(r.device_id, r.kind) for r in released],
            [("d1", "status"), ("d1", "command")],
        )
        self.assertEqual(released[0].message.value, "a")


if __name__ == "__main__":
    unittest.main()
