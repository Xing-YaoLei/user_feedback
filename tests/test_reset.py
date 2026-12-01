"""长期离线/序号失效导致的重置行为。"""

from __future__ import annotations

import unittest

from compact_topic import FakeClock, Topic
from compact_topic.models import RecordBatch, ResetNotification, SnapshotPage

from tests.helpers import drain_snapshot


class ResetTest(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = FakeClock()
        self.topic = Topic(name="reset", clock=self.clock, offline_timeout=10.0)

    def test_offline_subscription_gets_full_view_and_follow_position(self) -> None:
        self.topic.append("a", 1)
        self.topic.append("b", 2)
        sub = self.topic.subscribe("traveller")
        drain_snapshot(sub)
        sub.ack(2)

        # 离线期间主题继续变化。
        self.clock.advance(3)
        self.topic.append("c", 3)
        self.topic.delete("a")
        self.clock.advance(8)  # 总计 11，超过 10 的离线阈值

        result = sub.poll()
        self.assertIsInstance(result, ResetNotification)
        self.assertEqual(result.reason, "offline_timeout")
        # 重置视图包含当前全部有效键值，且接续位置等于当前高水位。
        self.assertEqual(result.view, {"b": 2, "c": 3})
        self.assertEqual(result.follow_position, self.topic.high_water)
        self.assertEqual(sub.position, result.follow_position)
        self.assertEqual(sub.phase, "live")

        # 确认接续位置后，后续读取只拿到重置点之后的新记录。
        sub.ack(result.follow_position)
        self.topic.append("d", 4)
        batch = sub.poll()
        self.assertIsInstance(batch, RecordBatch)
        self.assertEqual([r.key for r in batch.records], ["d"])

    def test_manual_reset_returns_new_complete_view(self) -> None:
        self.topic.append("a", 1)
        sub = self.topic.subscribe("s")
        drain_snapshot(sub)
        self.topic.append("a", 2)
        self.topic.append("b", 3)

        notification = sub.reset()
        self.assertEqual(notification.reason, "manual_reset")
        self.assertEqual(notification.view, {"a": 2, "b": 3})
        self.assertEqual(notification.follow_position, self.topic.high_water)

    def test_offset_out_of_range_after_history_evicted(self) -> None:
        self.topic.append("a", 1)
        sub = self.topic.subscribe("s")
        drain_snapshot(sub)
        sub.ack(1)

        # 用存储适配器模拟该订阅的状态已丢失、其所需历史被压缩。
        self.topic.unsubscribe("s")
        self.topic.append("a", 2)
        self.topic.append("a", 3)
        self.topic.compact()  # 无订阅，只保留 seq3
        self.assertEqual(
            [r.sequence for r in self.topic.records()], [3]
        )

        # 重新出现一个停在旧位置 1 的订阅（通过持久化状态构造）。
        from compact_topic import Subscription, SubscriptionState

        state = SubscriptionState(
            subscription_id="ghost",
            phase="live",
            position=1,
            last_seen=self.clock.now(),
        )
        self.topic._store.save_subscription(state)
        ghost = self.topic.get_subscription("ghost")

        result = ghost.poll()
        self.assertIsInstance(result, ResetNotification)
        self.assertEqual(result.reason, "offset_out_of_range")
        self.assertEqual(result.view, {"a": 3})
        self.assertEqual(result.follow_position, 3)

    def test_active_subscription_is_not_reset_while_within_timeout(self) -> None:
        self.topic.append("a", 1)
        sub = self.topic.subscribe("s")
        drain_snapshot(sub)
        self.clock.advance(9)  # 未超过 10
        batch = sub.poll()
        self.assertIsInstance(batch, RecordBatch)
        self.assertTrue(batch.is_empty)

    def test_snapshot_phase_is_not_interrupted_by_offline_timer(self) -> None:
        self.topic.append("a", 1)
        sub = self.topic.subscribe("slow-pager")
        self.clock.advance(50)  # 离线很久，但快照页仍要先读完
        page = sub.poll()
        self.assertIsInstance(page, SnapshotPage)
        self.assertTrue(page.is_last)
        # 读完快照进入实时阶段，活动时间被刷新；再离线超过阈值才触发重置。
        self.clock.advance(11)
        result = sub.poll()
        self.assertIsInstance(result, ResetNotification)
        self.assertEqual(result.reason, "offline_timeout")

    def test_clock_is_controllable_and_monotonic(self) -> None:
        self.assertEqual(self.clock.now(), 0.0)
        self.clock.advance(2.5)
        self.assertEqual(self.clock.now(), 2.5)
        with self.assertRaises(ValueError):
            self.clock.advance(-1)


if __name__ == "__main__":
    unittest.main()
