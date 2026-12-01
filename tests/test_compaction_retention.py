"""压缩与历史保留：随有效订阅进度变化，墓碑按需保留。"""

from __future__ import annotations

import unittest

from compact_topic import FakeClock, Topic
from compact_topic.models import Record, RecordBatch

from tests.helpers import drain_snapshot


class CompactionRetentionTest(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = FakeClock()
        self.topic = Topic(name="retention", clock=self.clock, offline_timeout=10.0)

    def test_compaction_keeps_only_latest_value_per_key_before_horizon(self) -> None:
        self.topic.append("a", 1)  # seq1
        self.topic.append("b", 2)  # seq2
        self.topic.append("a", 3)  # seq3
        sub = self.topic.subscribe("s")
        drain_snapshot(sub)  # 位置 3
        sub.ack(3)

        report = self.topic.compact()
        self.assertEqual(report.horizon, 3)
        sequences = sorted(r.sequence for r in self.topic.records())
        # seq1 被 seq3 取代，只保留每个键的最新值。
        self.assertEqual(sequences, [2, 3])
        self.assertEqual(self.topic.current_view(), {"a": 3, "b": 2})
        self.assertIn(1, report.dropped_sequences)

    def test_tombstone_retained_for_subscriber_before_delete(self) -> None:
        self.topic.append("a", 1)  # seq1
        sub = self.topic.subscribe("slow")
        drain_snapshot(sub)
        sub.ack(1)

        self.topic.delete("a")          # seq2 墓碑
        self.topic.append("a", 99)      # seq3 重建
        self.topic.append("b", 2)       # seq4

        report = self.topic.compact()
        # 慢订阅停在 1，下界就是 1；墓碑 seq2 在下界内且仍被需要。
        self.assertEqual(report.horizon, 1)
        retained = {r.sequence: r for r in self.topic.records()}
        self.assertIn(2, retained)
        self.assertTrue(retained[2].tombstone)
        self.assertEqual(report.dropped_tombstones, 0)

        # 慢订阅按序读到墓碑（清旧值）和重建值。
        batch = sub.poll()
        self.assertIsInstance(batch, RecordBatch)
        self.assertEqual([r.sequence for r in batch.records], [2, 3, 4])
        sub.ack(batch.next_position)

        # 确认后再次压缩，墓碑可回收，视图保持不变。
        second = self.topic.compact()
        self.assertEqual(second.horizon, 4)
        self.assertEqual(second.dropped_tombstones, 1)
        self.assertEqual(self.topic.current_view(), {"a": 99, "b": 2})

    def test_snapshot_phase_subscriber_holds_back_horizon_through_snapshot_hw(self) -> None:
        self.topic.append("a", 1)  # seq1
        # 新订阅还停在快照阶段，快照高水位是 1。
        sub = self.topic.subscribe("paging")
        self.topic.delete("a")     # seq2
        self.topic.append("a", 7)  # seq3

        report = self.topic.compact()
        # 有效进度按快照高水位 1 计算，墓碑 seq2 仍在该订阅的视野内。
        self.assertEqual(report.horizon, 1)
        retained = {r.sequence: r for r in self.topic.records()}
        self.assertTrue(retained[2].tombstone)

        # 快照是不可变的：里面仍是创建那一刻的视图。
        view, follow, _ = drain_snapshot(sub)
        self.assertEqual(view, {"a": 1})
        self.assertEqual(follow, 1)
        batch = sub.poll()
        self.assertEqual([r.sequence for r in batch.records], [2, 3])

    def test_records_after_horizon_are_never_dropped(self) -> None:
        self.topic.append("a", 1)  # seq1
        sub = self.topic.subscribe("slow")
        drain_snapshot(sub)
        sub.ack(1)
        self.topic.append("a", 2)   # seq2 在下界之后
        self.topic.append("a", 3)   # seq3 在下界之后
        self.topic.append("a", 4)   # seq4 在下界之后

        report = self.topic.compact()
        self.assertEqual(report.horizon, 1)
        sequences = sorted(r.sequence for r in self.topic.records())
        # 即使是同一个键的连续覆盖，下界之后一条都不能丢。
        self.assertEqual(sequences, [1, 2, 3, 4])
        self.assertEqual(report.dropped_sequences, ())

    def test_horizon_advances_when_slow_subscription_catches_up(self) -> None:
        self.topic.append("a", 1)
        slow = self.topic.subscribe("slow")
        drain_snapshot(slow)
        slow.ack(1)
        fast = self.topic.subscribe("fast")
        drain_snapshot(fast)
        fast.ack(1)

        self.topic.append("a", 2)  # seq2
        self.topic.append("a", 3)  # seq3
        fast.ack(3)

        # 慢的还在 1，下界取最小值。
        self.assertEqual(self.topic.retention_horizon(), 1)
        self.topic.compact()
        self.assertTrue(all(isinstance(r, Record) for r in self.topic.records()))
        self.assertIn(2, [r.sequence for r in self.topic.records()])

        # 慢订阅追上来之后，下界前进，旧值可回收。
        slow.ack(3)
        self.assertEqual(self.topic.retention_horizon(), 3)
        report = self.topic.compact()
        self.assertEqual(sorted(r.sequence for r in self.topic.records()), [3])
        self.assertIn(2, report.dropped_sequences)

    def test_unsubscribing_releases_retention_constraint(self) -> None:
        self.topic.append("a", 1)
        sub = self.topic.subscribe("only")
        drain_snapshot(sub)
        sub.ack(1)
        self.topic.delete("a")  # seq2 墓碑
        self.topic.compact()
        # 订阅还活着，墓碑必须保留。
        self.assertIn(2, [r.sequence for r in self.topic.records()])

        self.topic.unsubscribe("only")
        report = self.topic.compact()
        self.assertEqual(report.horizon, 2)
        self.assertEqual(report.dropped_tombstones, 1)
        self.assertEqual(self.topic.records(), [])

    def test_expired_subscription_no_longer_holds_back_retention(self) -> None:
        self.topic.append("a", 1)
        sub = self.topic.subscribe("idle")
        drain_snapshot(sub)
        sub.ack(1)
        self.topic.delete("a")  # seq2

        self.clock.advance(5)
        self.assertEqual(self.topic.retention_horizon(), 1)
        self.clock.advance(6)  # 总计 11 > 10
        # 离线后不再算有效订阅，下界直接推进到高水位。
        self.assertEqual(self.topic.retention_horizon(), 2)
        report = self.topic.compact()
        self.assertEqual(report.dropped_tombstones, 1)

    def test_no_active_subscription_compacts_everything_but_view_survives(self) -> None:
        self.topic.append("a", 1)
        self.topic.append("b", 2)
        self.topic.delete("a")
        self.topic.append("b", 5)

        report = self.topic.compact()
        self.assertEqual(report.horizon, 4)
        # 只剩 b=5；墓碑和旧值全部回收。
        self.assertEqual(
            [(r.key, r.value) for r in self.topic.records()],
            [("b", 5)],
        )
        self.assertEqual(self.topic.current_view(), {"b": 5})

    def test_compaction_is_idempotent(self) -> None:
        self.topic.append("a", 1)
        self.topic.append("a", 2)
        self.topic.append("b", 3)
        first = self.topic.compact()
        snapshot_before = [(r.sequence, r.key, r.value) for r in self.topic.records()]
        second = self.topic.compact()
        self.assertEqual(second.removed, 0)
        self.assertEqual(
            snapshot_before,
            [(r.sequence, r.key, r.value) for r in self.topic.records()],
        )
        self.assertGreater(first.removed, 0)


if __name__ == "__main__":
    unittest.main()
