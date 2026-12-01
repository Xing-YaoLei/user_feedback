"""题面主场景·结果一：几块可清除缓存 + 一块新旧共享大字典，空间充足。

核对：
- 规划返回确定的可执行顺序（逐出哪两块缓存、按什么顺序加载两个新块、
  最后切换）；
- 逐步占用快照与峰值 264/300（共享大字典 120 只计一次）；
- 计划能交给 BlockStore 真实执行，容量全程不越界，终态集合正确；
- ConfigClient 端到端执行后启用版本切到 v2，而切换前 v1 持续服务。
"""

import sys
import unittest
from pathlib import Path

_HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(_HERE))
sys.path.insert(0, str(_HERE.parent))

from config_pack_loader import (  # noqa: E402
    BlockStore,
    OpKind,
    PlanStatus,
    execute_plan,
)
from config_pack_loader import scenario as scen  # noqa: E402
from config_pack_loader.planner import plan_upgrade  # noqa: E402


class HeadlineSuccessTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.request = scen.build_request(scen.CAPACITY_OK)
        cls.plan = plan_upgrade(cls.request)

    def test_status_and_capacity_accounting(self) -> None:
        plan = self.plan
        self.assertEqual(plan.status, PlanStatus.READY)
        self.assertTrue(plan.ok)
        self.assertFalse(plan.blocked)
        self.assertEqual(plan.capacity, 300)
        self.assertEqual(plan.initial_usage, 224)
        # R = 224(初始) + 120(待加载) - 300(上限) = 44
        self.assertEqual(plan.required_reclaim, 44)
        self.assertEqual(plan.shortfall, 0)

        # 新旧共享的大字典：只出现一次、只计 120
        self.assertEqual(plan.shared_block_ids, (scen.SHARED_ID,))
        self.assertEqual(plan.shared_size, 120)
        # 目标工作集 = 120 + 70 + 50 = 240（共享块没有被重复计算）
        self.assertEqual(plan.target_block_ids,
                         (scen.SHARED_ID, scen.TARGET_RULES, scen.TARGET_FEATURES))
        self.assertEqual(plan.target_required_size, 240)

        # 确定性贪心：大小 40 的两块按 id 排序 catalog 先于 prices，
        # 逐块回收直到覆盖 R=44（catalog 40 不足，再加 prices 40）。
        self.assertEqual(
            plan.evict_block_ids,
            (scen.CACHE_CATALOG, scen.CACHE_PRICES),
        )
        self.assertEqual(
            plan.load_block_ids,
            (scen.TARGET_RULES, scen.TARGET_FEATURES),
        )
        self.assertEqual(plan.peak_usage, 264)
        self.assertEqual(plan.final_usage, 264)
        self.assertEqual(plan.pending_releases, ())

    def test_operation_order_and_per_step_snapshots(self) -> None:
        ops = self.plan.operations
        self.assertEqual(
            [op.kind for op in ops],
            [
                OpKind.EVICT,
                OpKind.EVICT,
                OpKind.LOAD,
                OpKind.LOAD,
                OpKind.SWITCH,
            ],
        )
        self.assertEqual(
            [op.block_id for op in ops],
            [
                scen.CACHE_CATALOG,
                scen.CACHE_PRICES,
                scen.TARGET_RULES,
                scen.TARGET_FEATURES,
                None,  # switch 不绑定块
            ],
        )
        # (usage_before, usage_after, running_peak)
        expected = [
            (224, 184, 224),  # 逐出 catalog 40
            (184, 144, 224),  # 逐出 prices 40（剩 shared120+metrics24）
            (144, 214, 224),  # 加载 rules 70
            (214, 264, 264),  # 加载 features 50 -> 峰值 264
            (264, 264, 264),  # 切换
        ]
        for op, (before, after, peak) in zip(ops, expected, strict=True):
            self.assertEqual(
                (op.usage_before, op.usage_after, op.peak_after),
                (before, after, peak),
                msg=f"op #{op.seq} {op.kind} {op.block_id}",
            )
            self.assertLessEqual(op.usage_after, scen.CAPACITY_OK)
            self.assertLessEqual(op.peak_after, scen.CAPACITY_OK)

        # 共享大字典既不被逐出也不需要重新加载。
        touched = {op.block_id for op in ops if op.block_id is not None}
        self.assertNotIn(scen.SHARED_ID, touched)

    def test_plan_is_deterministic(self) -> None:
        again = plan_upgrade(scen.build_request(scen.CAPACITY_OK))
        self.assertEqual(
            [(op.kind.value, op.block_id) for op in again.operations],
            [(op.kind.value, op.block_id) for op in self.plan.operations],
        )

    def test_execute_plan_against_in_memory_store(self) -> None:
        store = BlockStore.with_catalog(
            scen.canonical_blocks(), scen.CAPACITY_OK, scen.LOADED_BLOCKS
        )
        self.assertEqual(store.usage, 224)
        self.assertEqual(len(store.events), 4)  # 四块初始预载

        executed = execute_plan(self.plan, store)
        self.assertEqual(len(executed), 5)

        # 规划中的每个容量快照都被存储真实遵守（越界会抛 CapacityExceeded）。
        self.assertEqual(store.usage, 264)
        self.assertEqual(
            store.resident_ids(),
            frozenset(
                {
                    scen.SHARED_ID,
                    scen.CACHE_METRICS,  # 未被选中逐出的第三块缓存保留
                    scen.TARGET_RULES,
                    scen.TARGET_FEATURES,
                }
            ),
        )
        mutation_events = [(e.kind, e.block_id) for e in store.events[4:]]
        self.assertEqual(
            mutation_events,
            [
                ("evict", scen.CACHE_CATALOG),
                ("evict", scen.CACHE_PRICES),
                ("load", scen.TARGET_RULES),
                ("load", scen.TARGET_FEATURES),
            ],
        )
        # 切换门禁：目标 v2 的三块全部驻留。
        v2 = scen.canonical_versions()[scen.TARGET_V2]
        self.assertTrue(all(store.has(bid) for bid in v2.references()))
        # 旧版本 v1 的唯一块（共享大字典）在整个过程中始终驻留，
        # 因此当前配置在切换前一直可以服务。
        v1 = scen.canonical_versions()[scen.ACTIVE_V1]
        self.assertTrue(all(store.has(bid) for bid in v1.references()))

    def test_config_client_end_to_end_switch(self) -> None:
        client = scen.build_client(scen.CAPACITY_OK)
        self.assertTrue(client.is_serving(scen.ACTIVE_V1))

        plan = client.upgrade(scen.TARGET_V2)
        self.assertTrue(plan.ok, plan.reason)
        self.assertTrue(client.is_serving(scen.TARGET_V2))
        self.assertEqual(client.active_version, scen.TARGET_V2)
        self.assertEqual(client.store.usage, 264)
        self.assertTrue(client.store.has(scen.SHARED_ID))

        # 升级后再次规划到同一版本：无需任何搬迁。
        repeat = client.plan_upgrade(scen.TARGET_V2)
        self.assertTrue(repeat.ok)
        self.assertTrue(repeat.already_current)
        self.assertEqual(repeat.operations, ())
        self.assertEqual(repeat.peak_usage, 264)


if __name__ == "__main__":
    unittest.main(verbosity=2)
