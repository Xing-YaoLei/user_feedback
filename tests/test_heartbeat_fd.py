"""PhiFailureDetector 的单元测试。

运行方式（项目根目录）：

    python3 -m unittest discover -s tests -v

测试使用本地合成数据与调用方适配器（直接驱动检测器），不依赖任何外部服务。
"""

from __future__ import annotations

import math
import unittest

from heartbeat_fd import (
    DetectorConfig,
    HeartbeatResult as HR,
    PauseInterval,
    PhiFailureDetector,
)


def independent_phi(samples: list[int], effective_wait: int,
                    min_stddev: float, max_phi: float = 16.0):
    """测试侧独立重算：用与实现相同的定义重新推导 (mean, std, p, phi)。"""
    n = len(samples)
    mean = sum(samples) / n  # 总体均值
    var = sum((x - mean) ** 2 for x in samples) / n  # 总体方差（除以 N）
    std = max(math.sqrt(var), min_stddev)
    z = (effective_wait - mean) / std
    p = 0.5 * math.erfc(z / math.sqrt(2.0))
    if p <= 0.0:
        return mean, std, 0.0, max_phi
    phi = min(-math.log10(p), max_phi)
    return mean, std, p, phi


def independent_overlap(start: int, end: int,
                        intervals: list[PauseInterval]) -> int:
    """朴素线性扫描实现的暂停交叠时长，用于交叉验证二分实现。"""
    total = 0
    for iv in intervals:
        lo = max(start, iv.start_ns)
        hi = min(end, iv.end_ns)
        if hi > lo:
            total += hi - lo
    return total


class TestLatePauseWithDuplicateHeartbeat(unittest.TestCase):
    """题目主场景：跨越两个心跳间隔的暂停迟报，随后加入重复心跳。"""

    def setUp(self) -> None:
        self.detector = PhiFailureDetector(
            DetectorConfig(window_size=10, min_sample_count=3, min_stddev_ns=1.0)
        )
        self.m = "node-1"
        self.detector.register(self.m, generation=1, now_ns=0, seq=0)
        for seq, now in enumerate((100, 200, 300, 400), start=1):
            self.assertEqual(
                self.detector.heartbeat(self.m, 1, now, seq), HR.ACCEPTED
            )

    def test_full_interleaved_scenario(self) -> None:
        # ---- 迟报前查询 @500：样本 [100,100,100,100]，有效等待 100 ----
        before = self.detector.phi(self.m, now_ns=500)
        self.assertTrue(before.ready)
        self.assertEqual(before.valid_sample_count, 4)
        self.assertEqual(before.bound_revision, 0)
        self.assertEqual(before.current_raw_wait_ns, 100)
        self.assertEqual(before.current_effective_wait_ns, 100)
        self.assertEqual(before.current_deducted_ns, 0)
        self.assertEqual(before.history_deducted_ns, 0)

        exp_mean, exp_std, exp_p, exp_phi = independent_phi(
            [100, 100, 100, 100], 100, min_stddev=1.0
        )
        self.assertAlmostEqual(before.mean_ns, 100.0)
        self.assertAlmostEqual(before.stddev_ns, 1.0)  # 0 被下限抬到 1
        self.assertAlmostEqual(before.tail_probability, exp_p, places=12)
        self.assertAlmostEqual(before.phi, exp_phi, places=9)
        self.assertGreaterEqual(before.phi, 0.0)
        self.assertLessEqual(before.phi, 16.0)
        phi_before = before.phi

        # ---- 迟报暂停 [150,250)：跨越 [100,200)、[200,300) 两个间隔，各扣 50 ----
        rev = self.detector.report_pause(PauseInterval(150, 250))
        self.assertEqual(rev, 1)
        # 补报本身不接触成员：成员侧修订仍停留在 0，直到下次查询懒重算。
        self.assertEqual(self.detector.pause_revision, 1)

        # ---- 重复心跳（同代次、旧序号）：必须被忽略，不刷新最后心跳 ----
        self.assertEqual(
            self.detector.heartbeat(self.m, 1, now_ns=500, seq=2),
            HR.STALE_SEQUENCE,
        )
        # 同序号再来一次仍是重复。
        self.assertEqual(
            self.detector.heartbeat(self.m, 1, now_ns=999, seq=4),
            HR.STALE_SEQUENCE,
        )

        # ---- 迟报后同一时刻查询：历史样本被重算 ----
        after = self.detector.phi(self.m, now_ns=500)
        self.assertTrue(after.ready)
        self.assertEqual(after.bound_revision, 1)
        # 窗口 4 条原始间隔：(0,100),(100,200),(200,300),(300,400)
        # 扣除后有效时长：100, 50, 50, 100（零有效间隔才剔除，这里无零样本）。
        self.assertEqual(after.valid_sample_count, 4)
        self.assertEqual(after.history_deducted_ns, 100)  # 0+50+50+0
        # 当前等待 [400,500) 与暂停 [150,250) 不相交。
        self.assertEqual(after.current_raw_wait_ns, 100)
        self.assertEqual(after.current_deducted_ns, 0)
        self.assertEqual(after.current_effective_wait_ns, 100)
        self.assertEqual(after.total_deducted_ns, 100)

        exp_mean2, exp_std2, exp_p2, exp_phi2 = independent_phi(
            [100, 50, 50, 100], 100, min_stddev=1.0
        )
        self.assertAlmostEqual(after.mean_ns, exp_mean2, places=9)
        self.assertAlmostEqual(after.stddev_ns, exp_std2, places=9)
        self.assertAlmostEqual(after.tail_probability, exp_p2, places=12)
        self.assertAlmostEqual(after.phi, exp_phi2, places=9)
        # 样本分布被修正：均值从 100 降到 75，同等待下 phi 应上升。
        self.assertAlmostEqual(after.mean_ns, 75.0)
        self.assertLess(after.mean_ns, before.mean_ns)
        self.assertGreater(after.phi, phi_before)

        # ---- 新的有效心跳到达：重复心跳没有产生过幻影间隔 ----
        self.assertEqual(
            self.detector.heartbeat(self.m, 1, now_ns=600, seq=5), HR.ACCEPTED
        )
        again = self.detector.phi(self.m, now_ns=700)
        # 窗口现为 5 条：(0,100)->100, (100,200)->50, (200,300)->50,
        # (300,400)->100, (400,600)->200（暂停 250 早于 400，不扣）
        self.assertEqual(again.valid_sample_count, 5)
        self.assertEqual(again.history_deducted_ns, 100)
        self.assertEqual(again.current_raw_wait_ns, 100)
        mean3, std3, p3, phi3 = independent_phi(
            [100, 50, 50, 100, 200], 100, min_stddev=1.0
        )
        self.assertAlmostEqual(again.mean_ns, mean3, places=9)
        self.assertAlmostEqual(again.stddev_ns, std3, places=9)
        self.assertAlmostEqual(again.phi, phi3, places=9)
        self.assertEqual(again.bound_revision, 1)

    def test_late_pause_also_covers_current_wait(self) -> None:
        # 暂停迟报且覆盖“当前等待”部分：历史与当前等待都必须被扣。
        self.detector.report_pause(PauseInterval(420, 470))
        res = self.detector.phi(self.m, now_ns=500)
        self.assertEqual(res.bound_revision, 1)
        # 历史间隔 (300,400) 不受影响；当前等待 [400,500) 被扣 50。
        self.assertEqual(res.history_deducted_ns, 0)
        self.assertEqual(res.current_deducted_ns, 50)
        self.assertEqual(res.current_raw_wait_ns, 100)
        self.assertEqual(res.current_effective_wait_ns, 50)
        mean4, std4, p4, phi4 = independent_phi(
            [100, 100, 100, 100], 50, min_stddev=1.0
        )
        self.assertAlmostEqual(res.phi, phi4, places=9)

    def test_repeated_queries_are_stable_and_bound_to_revision(self) -> None:
        r1 = self.detector.phi(self.m, now_ns=450)
        r2 = self.detector.phi(self.m, now_ns=450)
        self.assertEqual(r1.bound_revision, r2.bound_revision)
        self.assertEqual(r1.phi, r2.phi)
        self.assertEqual(r1.total_deducted_ns, r2.total_deducted_ns)
        # 再来一段完全被覆盖的暂停：并集无变化，修订号不应增加。
        self.assertEqual(
            self.detector.report_pause(PauseInterval(160, 200)), 1
        )
        self.detector.report_pause(PauseInterval(200, 260))  # 与 [150,250) 合并扩展
        self.assertEqual(self.detector.pause_revision, 2)
        r3 = self.detector.phi(self.m, now_ns=450)
        self.assertEqual(r3.bound_revision, 2)


class TestPauseLedgerUnion(unittest.TestCase):
    def setUp(self) -> None:
        self.d = PhiFailureDetector()

    def test_overlapping_and_touching_intervals_union(self) -> None:
        r1 = self.d.report_pause(PauseInterval(10, 50))
        r2 = self.d.report_pause(PauseInterval(40, 80))  # 交叠
        r3 = self.d.report_pause(PauseInterval(80, 100))  # 端点相接
        self.assertEqual((r1, r2, r3), (1, 2, 3))
        union = self.d.pause_union()
        self.assertEqual(union, (PauseInterval(10, 100),))

    def test_disjoint_intervals_kept_separate(self) -> None:
        self.d.report_pause(PauseInterval(10, 20))
        self.d.report_pause(PauseInterval(40, 50))
        self.d.report_pause(PauseInterval(25, 35))
        self.assertEqual(
            self.d.pause_union(),
            (PauseInterval(10, 20), PauseInterval(25, 35), PauseInterval(40, 50)),
        )

    def test_redundant_report_does_not_bump_revision(self) -> None:
        self.d.report_pause(PauseInterval(10, 50))
        rev = self.d.report_pause(PauseInterval(20, 30))  # 完全被包含
        self.assertEqual(rev, 1)
        self.assertEqual(self.d.pause_revision, 1)

    def test_overlap_matches_naive_scan(self) -> None:
        ivs = [PauseInterval(0, 10), PauseInterval(15, 30), PauseInterval(100, 120)]
        for iv in ivs:
            self.d.report_pause(iv)
        snap = self.d._ledger.snapshot()
        from heartbeat_fd import _pause_overlap

        for start, end in ((0, 200), (5, 16), (29, 101), (50, 90), (119, 1000)):
            got = _pause_overlap(start, end, snap.starts, snap.ends)
            want = independent_overlap(start, end, ivs)
            self.assertEqual(got, want, (start, end))


class TestStaleGenerationAndSequence(unittest.TestCase):
    def setUp(self) -> None:
        self.d = PhiFailureDetector(
            DetectorConfig(window_size=5, min_sample_count=2)
        )
        self.d.register("m", generation=2, now_ns=0, seq=0)

    def test_old_generation_ignored(self) -> None:
        self.assertEqual(self.d.heartbeat("m", 2, 100, 1), HR.ACCEPTED)
        self.assertEqual(self.d.heartbeat("m", 1, 200, 99), HR.STALE_GENERATION)
        # 最后心跳未被旧代次刷新。
        res = self.d.phi("m", now_ns=200)
        self.assertEqual(res.current_raw_wait_ns, 100)

    def test_duplicate_and_regressed_sequence_ignored(self) -> None:
        self.d.heartbeat("m", 2, 100, 1)
        self.assertEqual(self.d.heartbeat("m", 2, 150, 1), HR.STALE_SEQUENCE)
        self.assertEqual(self.d.heartbeat("m", 2, 160, 0), HR.STALE_SEQUENCE)
        state = self.d._members["m"]
        self.assertEqual(len(state.raw_intervals), 1)
        self.assertEqual(state.last_heartbeat_ns, 100)
        self.assertEqual(state.last_seq, 1)

    def test_restart_clears_old_samples(self) -> None:
        for t in (100, 200, 300):
            self.d.heartbeat("m", 2, t, seq=t // 100)
        ready_before = self.d.phi("m", now_ns=350)
        self.assertTrue(ready_before.ready)

        # 更大代次 = 重启：旧样本清空。
        self.assertEqual(self.d.heartbeat("m", 3, 400, seq=0), HR.FIRST)
        after = self.d.phi("m", now_ns=450)
        self.assertFalse(after.ready)
        self.assertEqual(after.valid_sample_count, 0)
        self.assertEqual(after.current_raw_wait_ns, 50)
        self.assertEqual(after.history_deducted_ns, 0)

        # 旧代次在重启后也被拒绝。
        self.assertEqual(self.d.heartbeat("m", 2, 500, 999), HR.STALE_GENERATION)

    def test_restart_then_pause_history_starts_fresh(self) -> None:
        self.d.report_pause(PauseInterval(0, 1000))
        self.d.heartbeat("m", 2, 100, 1)
        self.d.heartbeat("m", 3, 200, 0)  # 重启
        self.d.heartbeat("m", 3, 300, 1)
        res = self.d.phi("m", now_ns=400)
        # 新代次唯一样本 (200,300) 完全落在暂停内 -> 零有效间隔，不参与统计。
        self.assertEqual(res.valid_sample_count, 0)
        self.assertEqual(res.history_deducted_ns, 100)
        self.assertFalse(res.ready)


class TestZeroEffectiveIntervalExcluded(unittest.TestCase):
    def test_pause_swallowing_intervals_yields_zero_effective(self) -> None:
        d = PhiFailureDetector(DetectorConfig(window_size=10, min_sample_count=2))
        d.register("m", 1, 0, 0)
        d.heartbeat("m", 1, 100, 1)
        d.heartbeat("m", 1, 200, 2)
        d.heartbeat("m", 1, 300, 3)
        # 暂停完全覆盖前两个间隔。
        d.report_pause(PauseInterval(0, 200))
        res = d.phi("m", now_ns=400)
        # 有效间隔：0, 0, 100 -> 仅 1 个有效样本，不足最低数量。
        self.assertEqual(res.valid_sample_count, 1)
        self.assertEqual(res.history_deducted_ns, 200)
        self.assertFalse(res.ready)
        self.assertIsNone(res.phi)

    def test_zero_length_raw_interval_excluded(self) -> None:
        d = PhiFailureDetector(DetectorConfig(min_sample_count=1))
        d.register("m", 1, 100, 0)
        # 同一时刻两个序号（可信时钟下的退化情况）：零长间隔。
        d.heartbeat("m", 1, 100, 1)
        d.heartbeat("m", 1, 200, 2)
        res = d.phi("m", now_ns=250)
        self.assertTrue(res.ready)
        self.assertEqual(res.valid_sample_count, 1)
        self.assertAlmostEqual(res.mean_ns, 100.0)


class TestWindowEviction(unittest.TestCase):
    def test_sliding_window_keeps_latest_raw_intervals(self) -> None:
        d = PhiFailureDetector(DetectorConfig(window_size=3, min_sample_count=2))
        d.register("m", 1, 0, 0)
        for seq in range(1, 6):  # 产生 5 条间隔，每条 100ns，最后心跳在 t=500
            d.heartbeat("m", 1, seq * 100, seq)
        state = d._members["m"]
        self.assertEqual(len(state.raw_intervals), 3)
        self.assertEqual(
            list(state.raw_intervals), [(200, 300), (300, 400), (400, 500)]
        )
        # 迟报暂停只可能影响窗口内保留下来的间隔。
        d.report_pause(PauseInterval(0, 250))
        res = d.phi("m", now_ns=700)
        # 仅 (200,300) 与暂停相交，被扣 50；更早的间隔已被窗口淘汰。
        self.assertEqual(res.history_deducted_ns, 50)
        self.assertEqual(res.valid_sample_count, 3)
        mean, std, p, phi = independent_phi([50, 100, 100], 200, min_stddev=1.0)
        self.assertAlmostEqual(res.phi, phi, places=9)
        self.assertAlmostEqual(res.mean_ns, mean, places=9)
        # 当前等待为 [500,700) = 200ns，与暂停不相交。
        self.assertEqual(res.current_raw_wait_ns, 200)
        self.assertEqual(res.current_deducted_ns, 0)

    def test_eviction_then_late_pause_keeps_arrays_aligned(self) -> None:
        d = PhiFailureDetector(DetectorConfig(window_size=2, min_sample_count=1))
        d.register("m", 1, 0, 0)
        for seq in range(1, 4):  # 间隔 (0,100),(100,200),(200,300)，窗口保留后两条
            d.heartbeat("m", 1, seq * 100, seq)
        d.report_pause(PauseInterval(50, 250))
        res = d.phi("m", now_ns=400)
        state = d._members["m"]
        self.assertEqual(len(state.effective_intervals_ns), 2)
        self.assertEqual(len(state.raw_intervals), 2)
        # (100,200) 与暂停交叠 100 -> 有效 0；(200,300) 交叠 50 -> 有效 50。
        self.assertEqual(list(state.effective_intervals_ns), [0, 50])
        self.assertEqual(res.valid_sample_count, 1)
        self.assertEqual(res.history_deducted_ns, 150)


class TestPhiNumerics(unittest.TestCase):
    def test_extreme_wait_caps_phi_without_nan_or_inf(self) -> None:
        d = PhiFailureDetector(
            DetectorConfig(min_sample_count=3, min_stddev_ns=1.0, max_phi=16.0)
        )
        d.register("m", 1, 0, 0)
        for t, seq in ((100, 1), (200, 2), (300, 3)):
            d.heartbeat("m", 1, t, seq)
        res = d.phi("m", now_ns=10_000_000_000)
        self.assertTrue(res.ready)
        self.assertTrue(math.isfinite(res.phi))
        self.assertFalse(math.isnan(res.phi))
        self.assertEqual(res.phi, 16.0)
        self.assertEqual(res.tail_probability, 0.0)

    def test_phi_never_negative_and_bounded(self) -> None:
        d = PhiFailureDetector(DetectorConfig(min_sample_count=2, min_stddev_ns=1.0))
        d.register("m", 1, 0, 0)
        for t, seq in ((100, 1), (200, 2), (300, 3)):
            d.heartbeat("m", 1, t, seq)
        for now in (300, 301, 350, 500, 10_000):
            res = d.phi("m", now_ns=now)
            self.assertGreaterEqual(res.phi, 0.0)
            self.assertLessEqual(res.phi, 16.0)
            self.assertTrue(math.isfinite(res.phi))
            # 尾概率允许因 erfc 下溢为 0（此时 phi 必须被封顶，而非 NaN/无穷）。
            self.assertTrue(math.isfinite(res.tail_probability))
            self.assertGreaterEqual(res.tail_probability, 0.0)
            if res.tail_probability == 0.0:
                self.assertEqual(res.phi, 16.0)

    def test_stddev_floor_applied(self) -> None:
        d = PhiFailureDetector(
            DetectorConfig(min_sample_count=3, min_stddev_ns=10.0)
        )
        d.register("m", 1, 0, 0)
        for t, seq in ((100, 1), (200, 2), (300, 3)):
            d.heartbeat("m", 1, t, seq)
        res = d.phi("m", now_ns=400)
        # 三个完全相同的间隔，总体标准差为 0，应被下限抬到 10。
        self.assertEqual(res.stddev_ns, 10.0)


class TestNotReady(unittest.TestCase):
    def test_below_min_sample_count(self) -> None:
        d = PhiFailureDetector(DetectorConfig(min_sample_count=3))
        d.register("m", 1, 0, 0)
        d.heartbeat("m", 1, 100, 1)
        d.heartbeat("m", 1, 200, 2)
        res = d.phi("m", now_ns=250)
        self.assertFalse(res.ready)
        self.assertEqual(res.valid_sample_count, 2)
        self.assertIsNone(res.phi)
        self.assertIsNone(res.mean_ns)
        self.assertIsNone(res.stddev_ns)
        # 未就绪也返回被扣时长与绑定修订。
        self.assertEqual(res.bound_revision, 0)
        self.assertEqual(res.current_effective_wait_ns, 50)

    def test_first_heartbeat_has_no_samples(self) -> None:
        d = PhiFailureDetector()
        d.register("m", 1, 0, 0)
        res = d.phi("m", now_ns=10)
        self.assertFalse(res.ready)
        self.assertEqual(res.valid_sample_count, 0)


class TestReportPauseDoesNotScanMembers(unittest.TestCase):
    def test_report_only_touches_ledger(self) -> None:
        d = PhiFailureDetector(DetectorConfig(min_sample_count=1))
        for i in range(20):
            d.register(f"m{i}", 1, 0, 0)
            d.heartbeat(f"m{i}", 1, 100, 1)
        # 所有成员都停留在修订 0。
        for st in d._members.values():
            self.assertEqual(st.applied_revision, 0)
        d.report_pause(PauseInterval(10, 90))
        # 补报后成员状态完全未被触碰。
        for st in d._members.values():
            self.assertEqual(st.applied_revision, 0)
            self.assertEqual(list(st.effective_intervals_ns), [100])
        # 查询单个成员才触发该成员的懒重算，其他成员仍停留旧修订。
        r = d.phi("m7", now_ns=200)
        self.assertEqual(r.bound_revision, 1)
        self.assertEqual(d._members["m7"].applied_revision, 1)
        self.assertEqual(d._members["m0"].applied_revision, 0)
        # m7 的历史间隔 (0,100) 被扣 80，有效 20；当前等待 (100,200) 不扣。
        self.assertEqual(r.history_deducted_ns, 80)
        self.assertEqual(r.current_deducted_ns, 0)


class TestConfigAndValidation(unittest.TestCase):
    def test_invalid_config_rejected(self) -> None:
        with self.assertRaises(ValueError):
            DetectorConfig(window_size=0)
        with self.assertRaises(ValueError):
            DetectorConfig(min_sample_count=0)
        with self.assertRaises(ValueError):
            DetectorConfig(window_size=2, min_sample_count=3)
        with self.assertRaises(ValueError):
            DetectorConfig(min_stddev_ns=0)
        with self.assertRaises(ValueError):
            DetectorConfig(max_phi=0)

    def test_invalid_pause_interval_rejected(self) -> None:
        with self.assertRaises(ValueError):
            PauseInterval(100, 50)
        with self.assertRaises(ValueError):
            PauseInterval(-1, 10)
        with self.assertRaises(TypeError):
            PauseInterval(1.0, 10)  # type: ignore[arg-type]

    def test_unknown_member_raises(self) -> None:
        d = PhiFailureDetector()
        with self.assertRaises(KeyError):
            d.heartbeat("ghost", 1, 100, 1)
        with self.assertRaises(KeyError):
            d.phi("ghost", now_ns=100)


class TestMultipleMembersIndependent(unittest.TestCase):
    def test_shared_pause_applied_per_member_on_query(self) -> None:
        d = PhiFailureDetector(DetectorConfig(min_sample_count=2, min_stddev_ns=1.0))
        d.register("a", 1, 0, 0)
        d.register("b", 1, 0, 0)
        # a: 间隔 100,100；b: 间隔 200,200。
        for t, seq in ((100, 1), (200, 2)):
            d.heartbeat("a", 1, t, seq)
        for t, seq in ((200, 1), (400, 2)):
            d.heartbeat("b", 1, t, seq)
        d.report_pause(PauseInterval(50, 150))
        ra = d.phi("a", now_ns=300)
        rb = d.phi("b", now_ns=500)
        # a: (0,100) 扣 50 -> 50；(100,200) 扣 50 -> 50；等待 (200,300) 不扣。
        self.assertEqual(ra.history_deducted_ns, 100)
        mean_a, _, _, phi_a = independent_phi([50, 50], 100, min_stddev=1.0)
        self.assertAlmostEqual(ra.mean_ns, mean_a, places=9)
        self.assertAlmostEqual(ra.phi, phi_a, places=9)
        # b: (0,200) 扣 100 -> 100；(200,400) 不扣 -> 200；等待 (400,500) 不扣。
        self.assertEqual(rb.history_deducted_ns, 100)
        mean_b, _, _, phi_b = independent_phi([100, 200], 100, min_stddev=1.0)
        self.assertAlmostEqual(rb.mean_ns, mean_b, places=9)
        self.assertAlmostEqual(rb.phi, phi_b, places=9)


if __name__ == "__main__":
    unittest.main(verbosity=2)
