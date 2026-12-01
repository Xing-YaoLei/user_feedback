"""边界情形、输入校验、执行器门禁与文本报告测试。"""

import sys
import unittest
from pathlib import Path

_HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(_HERE))
sys.path.insert(0, str(_HERE.parent))

from config_pack_loader import (  # noqa: E402
    BlockStore,
    ConfigVersion,
    CapacityExceeded,
    DictBlock,
    Operation,
    OpKind,
    PlanStatus,
    PlanningError,
    SwitchGateError,
    UpgradePlan,
    UpgradeRequest,
    execute_plan,
    plan_upgrade,
    render_plan,
)
from config_pack_loader import scenario as scen  # noqa: E402


class BoundaryTests(unittest.TestCase):
    def test_target_equals_active_needs_no_operations(self) -> None:
        # v1 的块（共享大字典）已全部加载。
        request = scen.build_request(scen.CAPACITY_OK,
                                    active_version=scen.ACTIVE_V1,
                                    target_version=scen.ACTIVE_V1)
        plan = plan_upgrade(request)
        self.assertTrue(plan.ok)
        self.assertTrue(plan.already_current)
        self.assertEqual(plan.operations, ())
        self.assertEqual(plan.peak_usage, scen.LOADED_USAGE)
        self.assertEqual(plan.evict_block_ids, ())
        self.assertEqual(plan.load_block_ids, ())

    def test_all_target_blocks_already_loaded_only_switches(self) -> None:
        loaded = scen.LOADED_BLOCKS + (scen.TARGET_RULES, scen.TARGET_FEATURES)
        request = UpgradeRequest(
            blocks=scen.canonical_blocks(),
            versions=scen.canonical_versions(),
            active_version=scen.ACTIVE_V1,
            target_version=scen.TARGET_V2,
            loaded_blocks=loaded,
            capacity=400,  # 初始 344 <= 400
        )
        plan = plan_upgrade(request)
        self.assertTrue(plan.ok)
        self.assertEqual(plan.load_block_ids, ())
        self.assertEqual(plan.evict_block_ids, ())
        self.assertEqual(
            [op.kind for op in plan.operations], [OpKind.SWITCH]
        )
        self.assertEqual(plan.initial_usage, 344)
        self.assertEqual(plan.peak_usage, 344)
        self.assertEqual(plan.final_usage, 344)

    def test_capacity_exactly_at_peak_is_accepted(self) -> None:
        # C=240：R=104，必须逐出全部三块缓存（合计恰好 104），
        # 终态/峰值恰好 240 == 上限。
        plan = plan_upgrade(scen.build_request(240))
        self.assertTrue(plan.ok, plan.reason)
        self.assertEqual(
            plan.evict_block_ids,
            (scen.CACHE_CATALOG, scen.CACHE_PRICES, scen.CACHE_METRICS),
        )
        self.assertEqual(plan.peak_usage, 240)
        self.assertEqual(plan.final_usage, 240)

        store = BlockStore.with_catalog(
            scen.canonical_blocks(), 240, scen.LOADED_BLOCKS
        )
        execute_plan(plan, store)  # 不得抛 CapacityExceeded
        self.assertEqual(store.usage, 240)

    def test_single_cache_exactly_covers_gap(self) -> None:
        # 构造最小场景：一个 30 的可清除缓存 + 共享块 100 + 新块 30；
        # 上限 130：初始 130，加载 30 -> R=30，逐出该缓存恰好补齐。
        blocks = {
            "shared": DictBlock("shared", 100),
            "cache": DictBlock("cache", 30),
            "new": DictBlock("new", 30),
        }
        versions = {
            "v1": ConfigVersion("v1", ("shared",)),
            "v2": ConfigVersion("v2", ("shared", "new")),
        }
        request = UpgradeRequest(
            blocks=blocks, versions=versions,
            active_version="v1", target_version="v2",
            loaded_blocks=("shared", "cache"), capacity=130,
        )
        plan = plan_upgrade(request)
        self.assertTrue(plan.ok)
        self.assertEqual(plan.evict_block_ids, ("cache",))
        self.assertEqual(plan.load_block_ids, ("new",))
        self.assertEqual(plan.peak_usage, 130)
        self.assertEqual(
            [op.kind for op in plan.operations],
            [OpKind.EVICT, OpKind.LOAD, OpKind.SWITCH],
        )


class InputValidationTests(unittest.TestCase):
    def test_unknown_active_version_raises(self) -> None:
        with self.assertRaises(PlanningError):
            plan_upgrade(scen.build_request(300, active_version="ghost"))

    def test_unknown_target_version_raises(self) -> None:
        with self.assertRaises(PlanningError):
            plan_upgrade(scen.build_request(300, target_version="ghost"))

    def test_version_referencing_missing_block_raises(self) -> None:
        versions = {
            "v1": ConfigVersion("v1", ("missing-block",)),
        }
        request = UpgradeRequest(
            blocks={}, versions=versions,
            active_version="v1", target_version="v1",
            loaded_blocks=(), capacity=10,
        )
        with self.assertRaises(PlanningError):
            plan_upgrade(request)

    def test_loaded_block_missing_from_catalog_raises(self) -> None:
        request = UpgradeRequest(
            blocks=scen.canonical_blocks(),
            versions=scen.canonical_versions(),
            active_version=scen.ACTIVE_V1,
            target_version=scen.TARGET_V2,
            loaded_blocks=("not-in-catalog",),
            capacity=300,
        )
        with self.assertRaises(PlanningError):
            plan_upgrade(request)

    def test_negative_capacity_rejected_at_request_construction(self) -> None:
        with self.assertRaises(ValueError):
            UpgradeRequest(
                blocks=scen.canonical_blocks(),
                versions=scen.canonical_versions(),
                active_version=scen.ACTIVE_V1,
                target_version=scen.TARGET_V2,
                loaded_blocks=scen.LOADED_BLOCKS,
                capacity=-1,
            )

    def test_loaded_usage_over_capacity_raises(self) -> None:
        with self.assertRaises(PlanningError):
            plan_upgrade(scen.build_request(100))  # 初始占用 224 > 100

    def test_active_version_blocks_must_be_resident(self) -> None:
        # 启用版本 v1 引用共享大字典，但已加载集合里没有它：
        # 当前配置无法继续服务，输入状态不自洽，应直接报错而非静默规划。
        request = UpgradeRequest(
            blocks=scen.canonical_blocks(),
            versions=scen.canonical_versions(),
            active_version=scen.ACTIVE_V1,
            target_version=scen.TARGET_V2,
            loaded_blocks=(scen.CACHE_CATALOG,),
            capacity=300,
        )
        with self.assertRaises(PlanningError):
            plan_upgrade(request)


class ExecutorGuardTests(unittest.TestCase):
    def test_blocked_plan_cannot_be_executed(self) -> None:
        blocked = plan_upgrade(scen.build_request(scen.CAPACITY_IMPOSSIBLE))
        self.assertEqual(blocked.status, PlanStatus.BLOCKED)
        store = BlockStore.with_catalog(
            scen.canonical_blocks(), scen.CAPACITY_IMPOSSIBLE, scen.LOADED_BLOCKS
        )
        with self.assertRaises(PlanningError):
            execute_plan(blocked, store)

    def test_switch_gate_raises_when_target_block_not_resident(self) -> None:
        # 手工构造一个 READY 计划，其 switch 门禁要求 "missing" 块。
        plan = UpgradePlan(
            status=PlanStatus.READY,
            active_version="v1",
            target_version="v2",
            capacity=10,
            target_block_ids=("missing",),
            shared_block_ids=(),
            shared_size=0,
            load_block_ids=(),
            evict_block_ids=(),
            operations=(
                Operation(1, OpKind.SWITCH, None, 0, 0, 0, 0),
            ),
            initial_usage=0,
            peak_usage=0,
            final_usage=0,
            required_reclaim=0,
            immediately_reclaimable=0,
            shortfall=0,
            pending_releases=(),
            reason="probe",
        )
        store = BlockStore.with_catalog({"missing": DictBlock("missing", 1)}, 10)
        self.assertFalse(store.has("missing"))
        with self.assertRaises(SwitchGateError):
            execute_plan(plan, store)

    def test_store_rejects_load_that_exceeds_capacity(self) -> None:
        store = BlockStore.with_catalog(
            {"small": DictBlock("small", 6), "big": DictBlock("big", 5)},
            capacity=10,
            loaded_blocks=("small",),
        )
        with self.assertRaises(CapacityExceeded):
            store.load("big")  # 6 + 5 = 11 > 10

    def test_store_evict_unknown_raises_key_error(self) -> None:
        store = BlockStore(
            source=type("S", (), {"get_block": staticmethod(lambda bid: DictBlock(bid, 1))})(),
            capacity=10,
        )
        with self.assertRaises(KeyError):
            store.evict("ghost")

    def test_on_event_callback_receives_steps(self) -> None:
        plan = plan_upgrade(scen.build_request(scen.CAPACITY_OK))
        store = BlockStore.with_catalog(
            scen.canonical_blocks(), scen.CAPACITY_OK, scen.LOADED_BLOCKS
        )
        events: list[tuple[str, str]] = []
        execute_plan(plan, store, on_event=lambda kind, bid, usage: events.append((kind, bid)))
        self.assertIn(("switch", scen.TARGET_V2), events)
        self.assertEqual(events[0], ("evict", scen.CACHE_CATALOG))


class ReportTests(unittest.TestCase):
    def test_render_ready_plan_contains_order_and_peak(self) -> None:
        plan = plan_upgrade(scen.build_request(scen.CAPACITY_OK))
        text = render_plan(plan)
        self.assertIn("[可行]", text)
        self.assertIn("峰值 264/300", text)
        self.assertIn("cache:catalog", text)
        self.assertIn("切换 config-v2", text)
        self.assertIn("blk:shared-core", text)

    def test_render_blocked_plan_lists_release(self) -> None:
        plan = plan_upgrade(
            scen.build_request(scen.CAPACITY_BLOCKED_PINNED, scen.pinned_holds())
        )
        text = render_plan(plan)
        self.assertIn("[阻塞]", text)
        self.assertIn("reader-old-9", text)
        self.assertIn("cache:metrics", text)
        self.assertIn("shortfall=14", text)


if __name__ == "__main__":
    unittest.main(verbosity=2)
