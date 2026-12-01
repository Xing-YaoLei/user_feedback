"""题面主场景·结果二：空间不足且旧版本读者仍持有缓存块。

同一套“三块可清除缓存 + 一块新旧共享大字典”数据，在更紧的上限
（250）下：旧读者 reader-old-9 仍持有 cache:metrics(24)，无持有缓存
最多回收 80，而缺口 R=94 → 规划 BLOCKED，精确指出待释放引用
(reader/version/block/size)，客户端保持 config-v1、存储零变更。

随后分别用“显式释放”和“可控时钟 TTL 到期”两条路径解除持有，
重新规划得到峰值 240/250 的可执行顺序并成功切换。

另含一个纯容量不足（无任何读者持有、上限 230 < 目标工作集所需）
分支：此时没有可释放引用，计划如实说明只能调上限/精简目标。
"""

import sys
import unittest
from pathlib import Path

_HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(_HERE))
sys.path.insert(0, str(_HERE.parent))

from config_pack_loader import (  # noqa: E402
    FakeClock,
    PlanStatus,
)
from config_pack_loader import scenario as scen  # noqa: E402
from config_pack_loader.planner import plan_upgrade  # noqa: E402


class HeadlineBlockedTests(unittest.TestCase):
    def test_blocked_plan_names_exact_pending_release(self) -> None:
        plan = plan_upgrade(
            scen.build_request(scen.CAPACITY_BLOCKED_PINNED, scen.pinned_holds())
        )
        self.assertEqual(plan.status, PlanStatus.BLOCKED)
        self.assertTrue(plan.blocked)
        self.assertFalse(plan.ok)
        self.assertEqual(plan.operations, ())  # 阻塞时不产出任何执行步骤

        # 算术核对：R=224+120-250=94；无持有候选 catalog40+prices40=80；
        # shortfall=14；被持有 metrics(24) 足以补齐。
        self.assertEqual(plan.required_reclaim, 94)
        self.assertEqual(plan.immediately_reclaimable, 80)
        self.assertEqual(plan.shortfall, 14)
        self.assertEqual(plan.peak_usage, scen.LOADED_USAGE)
        self.assertIsNone(plan.final_usage)

        self.assertEqual(len(plan.pending_releases), 1)
        pending = plan.pending_releases[0]
        self.assertEqual(pending.reader_id, scen.PINNED_READER)
        self.assertEqual(pending.version_id, scen.PINNED_READER_VERSION)
        self.assertEqual(pending.block_id, scen.CACHE_METRICS)
        self.assertEqual(pending.block_size, scen.CACHE_METRICS_SIZE)
        self.assertEqual(pending.reclaimable_size, scen.CACHE_METRICS_SIZE)
        self.assertIn(scen.PINNED_READER, pending.reason)

        # 共享大字典不是逐出候选，绝不出现在待释放列表里。
        pending_blocks = {p.block_id for p in plan.pending_releases}
        self.assertNotIn(scen.SHARED_ID, pending_blocks)
        self.assertIn("保持启用", plan.reason)

    def test_client_blocked_upgrade_keeps_active_and_store_unchanged(self) -> None:
        clock = FakeClock(start=1000.0)
        client = scen.build_client(
            scen.CAPACITY_BLOCKED_PINNED, clock=clock, preload_reader=True
        )
        events_before = len(client.store.events)
        self.assertEqual(len(client.readers.active_readers()), 1)

        plan = client.upgrade(scen.TARGET_V2)
        self.assertEqual(plan.status, PlanStatus.BLOCKED)

        # 保持当前版本继续服务；存储没有因为“升级”执行任何操作。
        self.assertTrue(client.is_serving(scen.ACTIVE_V1))
        self.assertEqual(client.active_version, scen.ACTIVE_V1)
        self.assertEqual(len(client.store.events), events_before)
        self.assertEqual(client.store.usage, scen.LOADED_USAGE)
        self.assertEqual(
            client.store.resident_ids(), frozenset(scen.LOADED_BLOCKS)
        )

    def test_explicit_release_then_replan_produces_executable_order(self) -> None:
        client = scen.build_client(scen.CAPACITY_BLOCKED_PINNED, preload_reader=True)

        blocked = client.plan_upgrade(scen.TARGET_V2)
        self.assertEqual(blocked.status, PlanStatus.BLOCKED)

        lease = client.release_reader(scen.PINNED_READER)
        self.assertIsNotNone(lease)
        self.assertEqual(lease.block_ids, (scen.CACHE_METRICS,))
        self.assertEqual(client.readers.active_readers(), ())

        plan = client.upgrade(scen.TARGET_V2)
        self.assertTrue(plan.ok, plan.reason)
        # R=94：catalog40+prices40=80 不足，再逐出 metrics24 => 104。
        self.assertEqual(
            plan.evict_block_ids,
            (scen.CACHE_CATALOG, scen.CACHE_PRICES, scen.CACHE_METRICS),
        )
        self.assertEqual(
            [op.block_id for op in plan.operations],
            [
                scen.CACHE_CATALOG,
                scen.CACHE_PRICES,
                scen.CACHE_METRICS,
                scen.TARGET_RULES,
                scen.TARGET_FEATURES,
                None,
            ],
        )
        # 224 -> 184 -> 144 -> 120 -> 190 -> 240(峰值) -> 240 切换
        self.assertEqual(plan.peak_usage, 240)
        self.assertEqual(plan.final_usage, 240)
        self.assertLessEqual(plan.peak_usage, scen.CAPACITY_BLOCKED_PINNED)

        self.assertTrue(client.is_serving(scen.TARGET_V2))
        self.assertEqual(client.store.usage, 240)
        self.assertEqual(
            client.store.resident_ids(),
            frozenset({scen.SHARED_ID, scen.TARGET_RULES, scen.TARGET_FEATURES}),
        )
        # v2 所需块全部就绪。
        v2 = scen.canonical_versions()[scen.TARGET_V2]
        self.assertTrue(all(client.store.has(b) for b in v2.references()))

    def test_controllable_clock_ttl_expiry_unblocks_plan(self) -> None:
        clock = FakeClock(start=1000.0)
        client = scen.build_client(scen.CAPACITY_BLOCKED_PINNED, clock=clock)
        client.acquire_reader(
            scen.PINNED_READER,
            version_id=scen.ACTIVE_V1,
            block_ids=(scen.CACHE_METRICS,),
            ttl=30,  # release_at = 1030
        )

        self.assertEqual(client.plan_upgrade(scen.TARGET_V2).status, PlanStatus.BLOCKED)

        clock.advance(29)  # 1029：租约未到期
        self.assertEqual(client.plan_upgrade(scen.TARGET_V2).status, PlanStatus.BLOCKED)

        expired = client.readers.expire_due()
        self.assertEqual(expired, [])  # 1029 仍未到期

        clock.advance(1)  # 1030：到达截止时间（<= 判定）
        expired = client.readers.expire_due()
        self.assertEqual(expired, [scen.PINNED_READER])

        plan = client.plan_upgrade(scen.TARGET_V2)
        self.assertEqual(plan.status, PlanStatus.READY)
        self.assertEqual(plan.peak_usage, 240)
        self.assertEqual(
            plan.evict_block_ids,
            (scen.CACHE_CATALOG, scen.CACHE_PRICES, scen.CACHE_METRICS),
        )

    def test_pure_capacity_shortfall_without_holds_has_no_fake_releases(self) -> None:
        # 上限 230 < 目标工作集 + 必须保留的共享块折算后的可行下界：
        # 即使三块缓存全部逐出（回收 104），R=114 仍缺 10。
        plan = plan_upgrade(scen.build_request(scen.CAPACITY_IMPOSSIBLE))
        self.assertEqual(plan.status, PlanStatus.BLOCKED)
        self.assertEqual(plan.required_reclaim, 114)
        self.assertEqual(plan.immediately_reclaimable, 104)
        self.assertEqual(plan.shortfall, 10)
        self.assertEqual(plan.pending_releases, ())
        self.assertIn("调大装载上限", plan.reason)

        # 客户端同样保持 v1。
        client = scen.build_client(scen.CAPACITY_IMPOSSIBLE)
        result = client.upgrade(scen.TARGET_V2)
        self.assertEqual(result.status, PlanStatus.BLOCKED)
        self.assertTrue(client.is_serving(scen.ACTIVE_V1))


if __name__ == "__main__":
    unittest.main(verbosity=2)
