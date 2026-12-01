"""队列别名改动后，仍按稳定订阅身份定位原订阅的断言。"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

# 兼容 discover / 单模块 dotted / 直接运行文件三种启动方式。
_TESTS_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(_TESTS_DIR))
sys.path.insert(0, str(_TESTS_DIR.parent))

from support import make_request, make_world  # noqa: E402


class AliasRoutingTests(unittest.TestCase):
    def test_alias_rename_routes_redelivery_to_new_alias(self) -> None:
        world = make_world()
        scenario = world.scenario
        assert scenario is not None
        clock = world.clock

        # 别名迁移：旧别名 -> 新别名（物理队列也换名），旧绑定摘除。
        world.queues.rename("queue.notify.main", "queue.notify.v2", queue="q.notify.v2")
        old_alias = world.subscriptions.rename_queue_alias(
            "sub-notify-001", "queue.notify.v2", at=clock.now()
        )
        self.assertEqual(old_alias, "queue.notify.main")

        record = scenario.record("notify")
        # 原投递记录保留投递时的旧别名快照。
        self.assertEqual(record.queue_alias, "queue.notify.main")
        # 用记录里的旧别名已经解析不到队列——不能拿快照别名直接路由。
        self.assertIsNone(world.queues.resolve("queue.notify.main"))
        self.assertIsNotNone(world.queues.resolve("queue.notify.v2"))

        result = world.service.redeliver(
            record, "sub-notify-001", make_request("REQ-ALIAS-1")
        )
        self.assertTrue(result.ok, result.message)
        receipt = result.receipt
        assert receipt is not None

        self.assertEqual(receipt.original_queue_alias, "queue.notify.main")
        self.assertEqual(receipt.resolved_queue_alias, "queue.notify.v2")
        self.assertEqual(receipt.target_queue, "q.notify.v2")

        # 消息落到新物理队列，旧队列零消息。
        self.assertEqual(world.broker.sent_count, 1)
        self.assertEqual(world.broker.sent[0].destination, "q.notify.v2")
        self.assertEqual(world.broker.messages_for("q.notify.main"), [])
        self.assertEqual(
            world.broker.sent[0].message.headers["x-subscription-id"],
            "sub-notify-001",
        )

    def test_alias_string_changes_while_physical_queue_stays(self) -> None:
        world = make_world()
        scenario = world.scenario
        assert scenario is not None

        world.queues.bind("queue.notify.v3", "q.notify.main")
        world.subscriptions.get("sub-notify-001").queue_alias = "queue.notify.v3"

        result = world.service.redeliver(
            scenario.record("notify"),
            "sub-notify-001",
            make_request("REQ-ALIAS-2"),
        )
        self.assertTrue(result.ok, result.message)
        self.assertEqual(result.receipt.resolved_queue_alias, "queue.notify.v3")
        self.assertEqual(result.receipt.target_queue, "q.notify.main")
        self.assertEqual(len(world.broker.messages_for("q.notify.main")), 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
