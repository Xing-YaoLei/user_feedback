"""删除同一键后立即重建：快照不可变 + 从接续位置读到重建记录。"""

from __future__ import annotations

import unittest

from compact_topic import FakeClock, Topic
from compact_topic.models import RecordBatch, SnapshotPage

from tests.helpers import drain_snapshot


class DeleteRecreateTest(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = FakeClock()
        self.topic = Topic(name="delete-recreate", clock=self.clock)

    def test_paging_reader_finishes_same_snapshot_version_before_recreate(self) -> None:
        self.topic.append("k", "old")  # seq1
        self.topic.append("other", 1)  # seq2

        # 每页 1 条，快照共 2 页，读者读完第一页。
        sub = self.topic.subscribe("pager")
        first = sub.poll(max_records=1)
        self.assertIsInstance(first, SnapshotPage)
        self.assertFalse(first.is_last)

        # 翻页过程中删除并重建同一个键。
        self.topic.delete("k")      # seq3
        self.topic.append("k", "new")  # seq4

        # 第二页仍然来自同一份不可变快照，读到的是旧视图。
        second = sub.poll(max_records=1)
        self.assertIsInstance(second, SnapshotPage)
        self.assertTrue(second.is_last)
        self.assertEqual(second.snapshot_id, first.snapshot_id)
        view = dict(first.items) | dict(second.items)
        self.assertEqual(view, {"k": "old", "other": 1})
        self.assertEqual(second.follow_position, 2)

        # 从返回的接续位置 2 接上，先墓碑后重建，顺序明确。
        batch = sub.poll()
        self.assertIsInstance(batch, RecordBatch)
        self.assertEqual(
            [(r.sequence, r.tombstone, r.value) for r in batch.records],
            [(3, True, None), (4, False, "new")],
        )
        self.assertEqual(batch.next_position, 4)
        sub.ack(4)
        self.assertEqual(self.topic.current_view(), {"k": "new", "other": 1})

    def test_snapshot_remains_immutable_after_later_compaction(self) -> None:
        self.topic.append("k", "v1")  # seq1
        sub = self.topic.subscribe("pager")
        snapshot_id = sub._state.snapshot_id

        self.topic.append("k", "v2")  # seq2
        self.topic.delete("k")        # seq3
        self.topic.append("k", "v3")  # seq4
        # 解除该订阅对历史保留的约束后，日志可以真正压缩；
        # 但它持有的快照是独立固化的，不受影响。
        self.topic.unsubscribe("pager")
        self.topic.compact()

        # 订阅持有的快照仍可完整读出创建时的内容。
        snapshot = self.topic._require_snapshot(snapshot_id)
        self.assertEqual(snapshot.view, {"k": "v1"})

        # 用同一份快照重新构造一个句柄，验证翻页内容不变。
        from compact_topic import Subscription, SubscriptionState

        state = SubscriptionState(
            subscription_id="pager-reborn",
            phase="snapshot",
            snapshot_id=snapshot_id,
            last_seen=self.clock.now(),
        )
        self.topic._store.save_subscription(state)
        reborn = self.topic.get_subscription("pager-reborn")
        view, follow, _ = drain_snapshot(reborn)
        self.assertEqual(view, {"k": "v1"})
        self.assertEqual(follow, 1)

        # 接续位置 1 已被压缩跳过：实时读取收到越界重置，
        # 重置视图就是当前视图，接续位置推进到当前高水位 4。
        from compact_topic import ResetNotification

        result = reborn.poll()
        self.assertIsInstance(result, ResetNotification)
        self.assertEqual(result.reason, "offset_out_of_range")
        self.assertEqual(result.view, {"k": "v3"})
        self.assertEqual(result.follow_position, 4)

    def test_new_subscriber_after_recreate_sees_only_rebuilt_value(self) -> None:
        self.topic.append("k", "old")
        self.topic.delete("k")
        self.topic.append("k", "new")
        sub = self.topic.subscribe("latecomer")
        view, follow, _ = drain_snapshot(sub)
        self.assertEqual(view, {"k": "new"})
        self.assertEqual(follow, 3)
        # 快照之后没有新写入，实时读取为空批。
        batch = sub.poll()
        self.assertIsInstance(batch, RecordBatch)
        self.assertTrue(batch.is_empty)

    def test_delete_and_recreate_each_get_distinct_sequences(self) -> None:
        self.topic.append("k", 1)
        tombstone = self.topic.delete("k")
        rebuilt = self.topic.append("k", 2)
        self.assertEqual([r.sequence for r in self.topic.records()], [1, 2, 3])
        self.assertTrue(tombstone.tombstone)
        self.assertFalse(rebuilt.tombstone)
        self.assertEqual(rebuilt.value, 2)


if __name__ == "__main__":
    unittest.main()
