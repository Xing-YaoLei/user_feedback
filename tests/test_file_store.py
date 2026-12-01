"""文件型存储适配器：进程重开后日志、快照、订阅与高水位都还在。"""

from __future__ import annotations

import json
import os
import tempfile
import unittest

from compact_topic import FakeClock, FileTopicStore, Topic
from compact_topic.models import RecordBatch

from tests.helpers import drain_snapshot


class FileStoreTest(unittest.TestCase):
    def setUp(self) -> None:
        self._temp_dir = tempfile.TemporaryDirectory(prefix="compact-topic-")
        self.directory = os.path.join(self._temp_dir.name, "data")

    def tearDown(self) -> None:
        self._temp_dir.cleanup()

    def test_reopen_topic_keeps_log_snapshots_and_subscription(self) -> None:
        clock = FakeClock()
        topic = Topic.open_directory(self.directory, name="persist", clock=clock)
        topic.append("a", 1)
        topic.append("b", 2)
        topic.delete("a")

        sub = topic.subscribe("resume-me")
        drain_snapshot(sub)
        sub.ack(3)
        topic.append("c", 4)  # seq4，订阅还没读

        # 重新打开：全新的 Topic 实例、同一份目录数据。
        reopened = Topic.open_directory(self.directory, name="persist", clock=clock)
        self.assertEqual(reopened.high_water, 4)
        self.assertEqual(reopened.current_view(), {"b": 2, "c": 4})

        resumed = reopened.get_subscription("resume-me")
        self.assertEqual(resumed.position, 3)
        batch = resumed.poll()
        self.assertIsInstance(batch, RecordBatch)
        self.assertEqual([(r.sequence, r.key) for r in batch.records], [(4, "c")])
        resumed.ack(4)

        # 落盘文件结构符合约定。
        self.assertTrue(os.path.exists(os.path.join(self.directory, "log.jsonl")))
        self.assertTrue(os.path.exists(os.path.join(self.directory, "high_water.json")))
        self.assertTrue(
            os.path.isdir(os.path.join(self.directory, "subscriptions"))
        )
        self.assertTrue(os.path.isdir(os.path.join(self.directory, "snapshots")))

    def test_high_water_persists_across_full_compaction(self) -> None:
        topic = Topic.open_directory(self.directory, name="hw", clock=FakeClock())
        topic.append("a", 1)
        topic.delete("a")
        topic.compact()
        self.assertEqual(topic.records(), [])

        reopened = Topic.open_directory(self.directory, name="hw", clock=FakeClock())
        self.assertEqual(reopened.high_water, 2)
        record = reopened.append("a", 2)
        self.assertEqual(record.sequence, 3)

        with open(os.path.join(self.directory, "high_water.json"), encoding="utf-8") as fh:
            self.assertEqual(json.load(fh), {"high_water": 3})

    def test_compaction_rewrites_log_file_and_view_matches(self) -> None:
        topic = Topic.open_directory(self.directory, name="compact", clock=FakeClock())
        topic.append("a", 1)  # seq1，让订阅快照的高水位为 1
        sub = topic.subscribe("s")
        drain_snapshot(sub)  # 读完高水位 1 的快照，进入实时阶段
        topic.append("a", 2)  # seq2
        topic.append("a", 3)  # seq3
        sub.ack(3)
        # 解除订阅约束后，整个日志都在下界以内，seq2 被 seq3 取代。
        topic.unsubscribe("s")
        report = topic.compact()
        self.assertIn(2, report.dropped_sequences)
        self.assertEqual([r.sequence for r in topic.records()], [3])

        # 直接检查文件内容，确认重写后的日志只含保留记录。
        with open(os.path.join(self.directory, "log.jsonl"), encoding="utf-8") as fh:
            lines = [line for line in fh.read().splitlines() if line.strip()]
        self.assertEqual(len(lines), len(topic.records()))
        sequences = [json.loads(line)["sequence"] for line in lines]
        self.assertEqual(sequences, [r.sequence for r in topic.records()])

        reopened = Topic.open_directory(self.directory, name="compact", clock=FakeClock())
        self.assertEqual(reopened.current_view(), topic.current_view())

    def test_unsubscribe_removes_persisted_state_file(self) -> None:
        topic = Topic.open_directory(self.directory, name="unsub", clock=FakeClock())
        topic.subscribe("gone")
        path = os.path.join(self.directory, "subscriptions", "gone.json")
        self.assertTrue(os.path.exists(path))
        topic.unsubscribe("gone")
        self.assertFalse(os.path.exists(path))
        self.assertEqual(topic.store.list_subscriptions(), [])

    def test_store_can_be_constructed_directly_and_round_trips(self) -> None:
        store = FileTopicStore(os.path.join(self.directory, "raw"))
        topic = Topic(name="raw", clock=FakeClock(), store=store)
        topic.append("k", {"nested": [1, 2, 3]})
        snapshot = topic.create_snapshot()
        self.assertEqual(store.load_snapshot(snapshot.snapshot_id).view, snapshot.view)
        self.assertEqual(store.read_records(0)[0].value, {"nested": [1, 2, 3]})


if __name__ == "__main__":
    unittest.main()
