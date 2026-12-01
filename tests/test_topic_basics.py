"""序号传播、当前视图与快照的基础行为。"""

from __future__ import annotations

import unittest

from compact_topic import FakeClock, Topic
from compact_topic.models import RecordBatch, SnapshotPage

from tests.helpers import drain_snapshot


class TopicBasicsTest(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = FakeClock()
        self.topic = Topic(name="basics", clock=self.clock)

    def test_sequence_starts_at_one_and_is_monotonic(self) -> None:
        r1 = self.topic.append("a", 1)
        r2 = self.topic.append("b", 2)
        r3 = self.topic.delete("a")
        self.assertEqual([r1.sequence, r2.sequence, r3.sequence], [1, 2, 3])
        self.assertEqual(self.topic.high_water, 3)
        self.assertTrue(r3.tombstone)
        self.assertIsNone(r3.value)

    def test_none_value_is_distinguished_from_tombstone(self) -> None:
        self.topic.append("a", None)
        self.assertEqual(self.topic.current_view(), {"a": None})
        self.topic.delete("a")
        self.assertEqual(self.topic.current_view(), {})

    def test_current_view_keeps_latest_value_and_honors_delete(self) -> None:
        self.topic.append("a", 1)
        self.topic.append("b", 2)
        self.topic.append("a", 3)
        self.topic.delete("b")
        self.topic.append("c", 4)
        self.assertEqual(self.topic.current_view(), {"a": 3, "c": 4})

    def test_high_water_survives_full_compaction_no_sequence_reuse(self) -> None:
        self.topic.append("a", 1)
        self.topic.delete("a")
        # 没有任何有效订阅，整个日志都可被压缩掉。
        report = self.topic.compact()
        self.assertEqual(report.after_count, 0)
        self.assertEqual(self.topic.high_water, 2)
        record = self.topic.append("a", 9)
        self.assertEqual(record.sequence, 3)

    def test_new_subscriber_reads_snapshot_then_live_records_in_order(self) -> None:
        self.topic.append("a", 1)
        self.topic.append("b", 2)
        self.topic.append("a", 3)

        sub = self.topic.subscribe("newbie")
        view, follow, pages = drain_snapshot(sub, page_size=1)
        self.assertEqual(view, {"a": 3, "b": 2})
        self.assertEqual(follow, 3)
        # 2 个键值对、每页 1 条 => 2 页，页码从 0 开始。
        self.assertEqual([p.page_index for p in pages], [0, 1])
        self.assertTrue(all(p.total_pages == 2 for p in pages))

        self.topic.append("c", 4)
        self.topic.delete("a")
        batch = sub.poll()
        self.assertIsInstance(batch, RecordBatch)
        self.assertEqual([r.sequence for r in batch.records], [4, 5])
        self.assertEqual(batch.next_position, 5)
        sub.ack(5)
        self.assertEqual(sub.position, 5)

    def test_empty_topic_snapshot_is_one_empty_page(self) -> None:
        sub = self.topic.subscribe("empty")
        page = sub.poll()
        self.assertIsInstance(page, SnapshotPage)
        self.assertTrue(page.is_last)
        self.assertEqual(page.items, ())
        self.assertEqual(page.follow_position, 0)
        self.assertEqual(page.total_pages, 1)

    def test_ack_never_goes_backwards(self) -> None:
        self.topic.append("a", 1)
        sub = self.topic.subscribe("s")
        drain_snapshot(sub)
        sub.ack(1)
        with self.assertRaises(ValueError):
            sub.ack(0)

    def test_duplicate_subscription_id_rejected(self) -> None:
        self.topic.subscribe("dup")
        with self.assertRaises(ValueError):
            self.topic.subscribe("dup")

    def test_unknown_subscription_and_closed_handling(self) -> None:
        from compact_topic import UnknownSubscriptionError, SubscriptionClosedError

        with self.assertRaises(UnknownSubscriptionError):
            self.topic.get_subscription("missing")

        sub = self.topic.subscribe("close-me")
        sub.close()
        with self.assertRaises(SubscriptionClosedError):
            sub.poll()
        self.topic.unsubscribe("close-me")
        with self.assertRaises(UnknownSubscriptionError):
            self.topic.get_subscription("close-me")


if __name__ == "__main__":
    unittest.main()
