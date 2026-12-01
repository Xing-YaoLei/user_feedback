"""旧版本读者持有“旧版本独有字典块”的释放规则测试。

扩展夹具在标准场景上增加一块 v1 独有的大字典 ``blk:legacy-dict``(36)，
v1 引用 ``共享大字典 + legacy``，v2 仍只引用 ``共享 + 两个新块``。
容量 272 时：

- R=108；三块可清除缓存合计只能回收 104，缺口 4；
- legacy 正被旧读者持有 → BLOCKED，待释放引用精确指向该读者与 legacy；
- 释放后规划选出 catalog(40)+prices(40)+legacy(36)，峰值 264，执行成功；
- 若 legacy 同时被两个读者持有，必须两条引用都释放才能逐出。
"""

import sys
import unittest
from pathlib import Path

_HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(_HERE))
sys.path.insert(0, str(_HERE.parent))

import _support as sup  # noqa: E402
from config_pack_loader import (  # noqa: E402
    BlockHold,
    ConfigClient,
    PlanStatus,
    UpgradeRequest,
)
from config_pack_loader import scenario as scen  # noqa: E402
from config_pack_loader.planner import plan_upgrade  # noqa: E402


class OldVersionBlockHoldTests(unittest.TestCase):
    def _request(self, holds):
        return UpgradeRequest(
            blocks=sup.legacy_blocks(),
            versions=sup.legacy_versions(),
            active_version=scen.ACTIVE_V1,
            target_version=scen.TARGET_V2,
            loaded_blocks=sup.LEGACY_LOADED,
            capacity=sup.LEGACY_CAPACITY,
            holds=tuple(holds),
        )

    def test_initial_math(self) -> None:
        req = self._request(())
        plan = plan_upgrade(req)
        self.assertTrue(plan.ok)
        # 无持有阻碍时，贪心按大小选 catalog40+prices40+legacy36=116 >= R108
        self.assertEqual(
            plan.evict_block_ids,
            (scen.CACHE_CATALOG, scen.CACHE_PRICES, sup.LEGACY_ID),
        )
        self.assertEqual(plan.peak_usage, 264)

    def test_blocked_points_to_old_reader_holding_legacy_block(self) -> None:
        holds = [
            BlockHold(scen.SHARED_ID, sup.LEGACY_READER, scen.ACTIVE_V1),
            BlockHold(sup.LEGACY_ID, sup.LEGACY_READER, scen.ACTIVE_V1),
        ]
        plan = plan_upgrade(self._request(holds))
        self.assertEqual(plan.status, PlanStatus.BLOCKED)
        self.assertEqual(plan.required_reclaim, 108)
        self.assertEqual(plan.immediately_reclaimable, 104)
        self.assertEqual(plan.shortfall, 4)

        pending = plan.pending_releases
        self.assertEqual(len(pending), 1)  # 只选了补齐缺口所需的 legacy 块
        self.assertEqual(pending[0].block_id, sup.LEGACY_ID)
        self.assertEqual(pending[0].reader_id, sup.LEGACY_READER)
        self.assertEqual(pending[0].version_id, scen.ACTIVE_V1)
        self.assertEqual(pending[0].block_size, sup.LEGACY_SIZE)
        # 共享块虽也被同一读者持有，但它是目标块，不在逐出候选中。
        self.assertNotIn(scen.SHARED_ID, {p.block_id for p in pending})
        self.assertEqual(plan.operations, ())

    def test_release_reader_then_upgrade_evicts_legacy_and_switches(self) -> None:
        client = ConfigClient(
            blocks=sup.legacy_blocks(),
            versions=sup.legacy_versions(),
            capacity=sup.LEGACY_CAPACITY,
            active_version=scen.ACTIVE_V1,
            loaded_blocks=sup.LEGACY_LOADED,
        )
        client.acquire_reader(
            sup.LEGACY_READER,
            version_id=scen.ACTIVE_V1,
            block_ids=(scen.SHARED_ID, sup.LEGACY_ID),
        )

        blocked = client.upgrade(scen.TARGET_V2)
        self.assertEqual(blocked.status, PlanStatus.BLOCKED)
        self.assertTrue(client.is_serving(scen.ACTIVE_V1))
        self.assertEqual(client.store.usage, sup.LEGACY_USAGE)  # 260，未改动

        client.release_reader(sup.LEGACY_READER)
        plan = client.upgrade(scen.TARGET_V2)
        self.assertTrue(plan.ok, plan.reason)
        self.assertEqual(
            plan.evict_block_ids,
            (scen.CACHE_CATALOG, scen.CACHE_PRICES, sup.LEGACY_ID),
        )
        self.assertEqual(plan.peak_usage, 264)
        self.assertTrue(client.is_serving(scen.TARGET_V2))
        self.assertEqual(
            client.store.resident_ids(),
            frozenset(
                {
                    scen.SHARED_ID,  # 新旧共享大字典保留
                    scen.CACHE_METRICS,  # 未被选中的第三块缓存保留
                    scen.TARGET_RULES,
                    scen.TARGET_FEATURES,
                }
            ),
        )
        self.assertEqual(client.store.usage, 264)

    def test_two_readers_on_same_block_both_references_must_release(self) -> None:
        client = ConfigClient(
            blocks=sup.legacy_blocks(),
            versions=sup.legacy_versions(),
            capacity=sup.LEGACY_CAPACITY,
            active_version=scen.ACTIVE_V1,
            loaded_blocks=sup.LEGACY_LOADED,
        )
        client.acquire_reader("reader-a", scen.ACTIVE_V1, block_ids=(sup.LEGACY_ID,))
        client.acquire_reader("reader-b", scen.ACTIVE_V1, block_ids=(sup.LEGACY_ID,))

        first = client.plan_upgrade(scen.TARGET_V2)
        self.assertEqual(first.status, PlanStatus.BLOCKED)
        self.assertEqual(
            {p.reader_id for p in first.pending_releases}, {"reader-a", "reader-b"}
        )
        # 同一 legacy 块的两条引用都在待释放列表中，各自给出回收大小。
        self.assertTrue(
            all(p.block_id == sup.LEGACY_ID and p.reclaimable_size == 36
                for p in first.pending_releases)
        )

        client.release_reader("reader-a")
        second = client.plan_upgrade(scen.TARGET_V2)
        self.assertEqual(second.status, PlanStatus.BLOCKED)
        self.assertEqual([p.reader_id for p in second.pending_releases], ["reader-b"])
        self.assertTrue(client.is_serving(scen.ACTIVE_V1))

        client.release_reader("reader-b")
        third = client.upgrade(scen.TARGET_V2)
        self.assertTrue(third.ok, third.reason)
        self.assertIn(sup.LEGACY_ID, third.evict_block_ids)
        self.assertTrue(client.is_serving(scen.TARGET_V2))


if __name__ == "__main__":
    unittest.main(verbosity=2)
