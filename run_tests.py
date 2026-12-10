"""AI-047 本地验收入口（本题公开契约的可执行核验）。

运行方式（与平台 verification 命令一致，使用指定解释器）::

    /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python run_tests.py

核验内容（逐条对应 question.json 的“验收条件”）：

数值（每组/每一版单独比较，相对误差 <= 1e-7，不做跨种子平均）
  1. 随题样例“判定样例”6 个参数组合，期望与 question.json 公布值逐项核对，
     并用 90 位 Decimal 对“具体 binary64 输入的精确值”独立复算同一统计量；
  2. “修订发布_种子13”8 个版本（初始 + 七组原子更正）与公布序列逐项核对；
  3. 种子 13 四种 (A,B) 组合的完整八版修订序列对 Decimal 参考；
  4. 独立种子 61/97（题面复核种子）及 0/7/42/12345 等校准种子的初始值
     与完整修订序列，全部逐版比对；
  5. 0..40 等更多种子的大规模扫描，用独立的 math.fsum 两遍参考交叉验证；
  6. 合成边界（n=2、整数配对、任意大零点+小抖动、任意修订消息）fuzz。

修订语义
  * 七组更正按 fixture.revisions 的给定顺序，每组原子生效、恰好输出一次，
    共 8 个输出；细粒度 apply_change/apply_group 与 run_lifecycle 一致；
  * 状态只含 6 个标量槽位，不保存输入行/变更消息；修订后 n 不变。

工作内存（标准库 tracemalloc，口径与验收条件字面一致）
  * 输入 rows、变更 groups 与所有验算参考都在 tracemalloc.start() 之前
    构造/计算（输入与验算器分开计量）；
  * 计量区覆盖“新建持续状态 -> 归档初始批 -> 七组修订 -> 收集 8 个结果”
    的整个调用期，读取 get_traced_memory() 的 peak，断言 <= 8192 字节，
    峰值包含结果列表与持续状态；
  * 另测单步 apply_group+covariance 峰值、状态自身 footprint；
  * 计量器有牙齿：在同一口径下运行“物化全部逐行残差历史”的反例实现，
    其峰值必须明显超过 8192；并演示朴素 raw-product 公式在
    (A=1,B=1,seed=13) 上数值失效（得到 0.0）而本实现通过。

工程
  * AST 静态检查 solution.py 只依赖 Python 标准库（fixture 为本目录随题材料）；
  * 子进程以 ``python -I solution.py`` 跑公开场景 CLI，核对 stdout JSON；
  * 全部读数写入 test_results.json；任一断言失败退出码 1。
"""

from __future__ import annotations

import ast
import gc
import hashlib
import json
import math
import os
import platform
import random
import subprocess
import sys
import time
import tracemalloc
from decimal import Decimal as D, getcontext

try:  # 验证捕获可能使用非 UTF-8 locale，保证中文输出不炸
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
except Exception:
    pass

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import fixture  # noqa: E402  随题提供的原始生成器（保持原样，不修改）
import solution  # noqa: E402
from solution import BUDGET_BYTES, CovarianceState, run_lifecycle  # noqa: E402

REL_TOL = 1e-7
FSUM_CROSS_TOL = 1e-11
getcontext().prec = 90

QUESTION_PATH = os.path.join(HERE, "question.json")
REPORT_PATH = os.path.join(HERE, "test_results.json")

# --------------------------------------------------------------------------- #
# 测试收集器
# --------------------------------------------------------------------------- #
CHECKS_TOTAL = 0
CHECKS_PASSED = 0
FAILURES: list[str] = []
RECORDS: list[dict] = []
VERSION_COMPARISONS = 0
MAX_REL = 0.0


def check(cond: bool, name: str, detail: str = "") -> bool:
    global CHECKS_TOTAL, CHECKS_PASSED
    CHECKS_TOTAL += 1
    if cond:
        CHECKS_PASSED += 1
        print(f"  [PASS] {name} {detail}")
        return True
    FAILURES.append(f"{name} :: {detail}")
    print(f"  [FAIL] {name} {detail}")
    return False


def rel_err(got: float, exp: float) -> float:
    if exp == 0.0:
        return abs(got)
    return abs(got - exp) / abs(exp)


def note_versions(pairs, label: str) -> dict:
    """逐版本比较并更新全局统计；返回该组记录。"""
    global VERSION_COMPARISONS, MAX_REL
    worst = 0.0
    worst_k = -1
    bad = []
    for k, (got, exp) in enumerate(pairs):
        r = rel_err(got, exp)
        VERSION_COMPARISONS += 1
        if r > MAX_REL:
            MAX_REL = r
        if r > worst:
            worst, worst_k = r, k
        if r > REL_TOL:
            bad.append((k, got, exp, r))
    rec = {"label": label, "versions": len(pairs), "worst_rel": worst,
           "worst_version": worst_k, "bad": bad[:3]}
    RECORDS.append(rec)
    return rec


# --------------------------------------------------------------------------- #
# 独立参考实现（验算器，计量区外运行）
# --------------------------------------------------------------------------- #
def decimal_covariance(rows) -> float:
    """90 位 Decimal 参考：把每个 binary64 输入视为其精确值后做中心协方差。

    已验证该定义的 ``float(...)`` 结果与 question.json 全部公布期望逐位相同。
    """
    n = len(rows)
    sx = sum((D.from_float(float(x)) for x, _ in rows), D(0))
    sy = sum((D.from_float(float(y)) for _, y in rows), D(0))
    mx = sx / n
    my = sy / n
    acc = D(0)
    for x, y in rows:
        acc += (D.from_float(float(x)) - mx) * (D.from_float(float(y)) - my)
    return float(acc / (n - 1))


def fsum_covariance(rows) -> float:
    """独立的两遍 math.fsum 参考（float64 高质量求和）。"""
    xs = [float(x) for x, _ in rows]
    ys = [float(y) for _, y in rows]
    n = len(rows)
    mx = math.fsum(xs) / n
    my = math.fsum(ys) / n
    return math.fsum((x - mx) * (y - my) for x, y in zip(xs, ys)) / (n - 1)


def decimal_series(rows, groups) -> list[float]:
    """按给定组顺序在参考侧回放修订，返回初始 + 每组后的 Decimal 协方差。"""
    cur = list(rows)
    out = [decimal_covariance(cur)]
    for group in groups:
        for i, _old, new in group:
            cur[i] = new
        out.append(decimal_covariance(cur))
    return out


def fsum_series(rows, groups) -> list[float]:
    cur = list(rows)
    out = [fsum_covariance(cur)]
    for group in groups:
        for i, _old, new in group:
            cur[i] = new
        out.append(fsum_covariance(cur))
    return out


def fixture_groups(rows, seed):
    """生成七组更正（与题面 revisions 同一确定性生成器）。"""
    return list(fixture.revisions(rows, seed))


def naive_raw_covariance(rows) -> float:
    """题面点名的错误/高风险公式：未平移、原始乘积直接相减。"""
    n = len(rows)
    sx = sum(x for x, _ in rows)
    sy = sum(y for _, y in rows)
    sxy = sum(x * y for x, y in rows)
    return (sxy - sx * sy / n) / (n - 1)


def bad_history_deployment(rows, groups):
    """反例被测物：把每一行残差物化成新的 (float,float) 元组列表并长期保存。"""
    ax, ay = rows[0]
    history = [(float(x) - ax, float(y) - ay) for x, y in rows]

    def cov(data):
        n = len(data)
        sx = sum(u for u, _ in data)
        sy = sum(v for _, v in data)
        sxy = sum(u * v for u, v in data)
        return (sxy - sx * sy / n) / (n - 1)

    out = [cov(history)]
    for group in groups:
        for i, _old, new in group:
            history[i] = (float(new[0]) - ax, float(new[1]) - ay)
        out.append(cov(history))
    return out


# --------------------------------------------------------------------------- #
# 各核验组
# --------------------------------------------------------------------------- #
def test_public_judgement_samples(question):
    print("== 1. 随题“判定样例”6 项（question.json 公布期望） ==")
    cases = question["随题样例"]["判定样例"]
    check(len(cases) == 6, "判定样例数量=6", f"got {len(cases)}")
    for idx, case in enumerate(cases):
        a, b, seed = case["参数"]
        pub = float(case["期望"])
        rows = fixture.observations(a, b, seed)
        got = CovarianceState().ingest(rows).covariance()
        oracle = decimal_covariance(rows)
        r = rel_err(got, pub)
        ro = rel_err(oracle, pub)
        check(r <= REL_TOL, f"sample#{idx} obs(A={a},B={b},seed={seed})",
              f"got={got!r} pub={pub!r} rel={r:.3e}")
        check(ro == 0.0, f"sample#{idx} Decimal 参考与公布值逐位一致",
              f"oracle={oracle!r} rel_vs_pub={ro:.3e}")
        note_versions([(got, pub)], f"public-sample-{idx}-a{a}b{b}s{seed}")


def test_public_revision_series(question):
    print("== 2. 种子13 修订发布序列 8 版（公布值 + 四种 A/B 组合） ==")
    pub_rev = [float(v) for v in question["随题样例"]["修订发布_种子13"]]
    check(len(pub_rev) == 8, "修订发布序列长度=8", f"got {len(pub_rev)}")

    rows13 = fixture.observations(1, 1, 13)
    groups13 = fixture_groups(rows13, 13)
    got13 = run_lifecycle(rows13, groups13)
    pairs = list(zip(got13, pub_rev))
    rec = note_versions(pairs, "public-revision-seed13-(1,1)")
    check(rec["worst_rel"] <= REL_TOL, "种子13 八版对公布序列全部 <=1e-7",
          f"worst_rel={rec['worst_rel']:.3e} @v{rec['worst_version']}")
    exact = [g == e for g, e in pairs]
    check(all(exact), "种子13 八版与公布值逐位相同（binary64 repr）",
          f"exact_flags={exact}")
    check(got13[0] == 2.7930125243338113e-07, "v0 与判定样例 (1,1,13) 一致",
          f"v0={got13[0]!r}")

    # 细粒度 API 与 run_lifecycle 必须给出同一序列（同序增量更新）。
    st = CovarianceState().ingest(rows13)
    granular = [st.covariance()]
    for g in groups13:
        st.apply_group(g)
        granular.append(st.covariance())
    check(granular == got13, "细粒度 apply_group 序列 == run_lifecycle 序列",
          f"maxdiff={max(abs(a-b) for a,b in zip(granular, got13)):.3e}")

    # 四种 (A,B) 组合的完整八版都对 Decimal 回放参考（公布序列对应 b=1）。
    for a in (0, 1):
        for b in (0, 1):
            rows = fixture.observations(a, b, 13)
            groups = fixture_groups(rows, 13)
            got = run_lifecycle(rows, groups)
            exp = decimal_series(rows, groups)
            rec = note_versions(list(zip(got, exp)), f"rev13-a{a}b{b}-decimal")
            check(rec["worst_rel"] <= REL_TOL,
                  f"seed13 修订序列 A={a} B={b} 八版对 Decimal 参考",
                  f"worst_rel={rec['worst_rel']:.3e} @v{rec['worst_version']}")
            # 偏移不变性：a=0 与 a=1 在同一 b 下统计量必须一致到浮点精度。
    for b in (0, 1):
        r0 = run_lifecycle(fixture.observations(0, b, 13),
                            fixture_groups(fixture.observations(0, b, 13), 13))
        rows1 = fixture.observations(1, b, 13)
        r1 = run_lifecycle(rows1, fixture_groups(rows1, 13))
        mr = max(rel_err(x, y) for x, y in zip(r0, r1))
        check(mr <= 1e-12, f"相反大零点偏移不变性 B={b}（A=0 vs A=1）",
              f"max_rel_between_combos={mr:.3e}")


def test_independent_seeds():
    print("== 3. 独立校准种子 61/97 与追加种子（初始值 + 修订序列） ==")
    # 题面公开复核种子的初始判定值
    for seed, pub_expected in [(61, 2.655460981584084e-07), (97, 2.74248759666673e-07)]:
        rows = fixture.observations(1, 1, seed)
        got = CovarianceState().ingest(rows).covariance()
        check(rel_err(got, pub_expected) <= REL_TOL,
              f"公开复核种子 seed={seed} (1,1) 初始值",
              f"got={got!r} pub={pub_expected!r} rel={rel_err(got, pub_expected):.3e}")

    deep_rev_seeds = [61, 97, 0, 7, 42, 12345]
    for seed in deep_rev_seeds:
        for a, b in [(1, 1), (0, 1)]:
            rows = fixture.observations(a, b, seed)
            groups = fixture_groups(rows, seed)
            got = run_lifecycle(rows, groups)
            exp = decimal_series(rows, groups)
            rec = note_versions(list(zip(got, exp)), f"deep-rev-s{seed}-a{a}b{b}")
            check(rec["worst_rel"] <= REL_TOL,
                  f"修订逐版 seed={seed} A={a} B={b}（8 版）",
                  f"worst_rel={rec['worst_rel']:.3e} @v{rec['worst_version']}")

    # 所有四种组合在核心种子上的初始值对 Decimal。
    for seed in [13, 61, 97, 20261211 % 100000]:
        for a in (0, 1):
            for b in (0, 1):
                rows = fixture.observations(a, b, seed)
                got = CovarianceState().ingest(rows).covariance()
                exp = decimal_covariance(rows)
                r = rel_err(got, exp)
                note_versions([(got, exp)], f"init-s{seed}-a{a}b{b}")
                check(r <= REL_TOL, f"初始 Decimal 对照 seed={seed} A={a} B={b}",
                      f"rel={r:.3e}")


def test_broad_fsum_sweep():
    print("== 4. 大规模种子扫描（math.fsum 独立两遍参考交叉验证） ==")
    global VERSION_COMPARISONS, MAX_REL
    seeds = list(range(0, 41)) + [61, 97, 256, 999, 12345]
    n_init = 0
    for seed in seeds:
        for a in (0, 1):
            for b in (0, 1):
                rows = fixture.observations(a, b, seed)
                got = CovarianceState().ingest(rows).covariance()
                exp = fsum_covariance(rows)
                r = rel_err(got, exp)
                note_versions([(got, exp)], f"fsum-init-s{seed}-a{a}b{b}")
                n_init += 1
                if r > FSUM_CROSS_TOL:
                    check(False, f"fsum 初始扫描 seed={seed} A={a} B={b}",
                          f"rel={r:.3e} got={got!r} exp={exp!r}")
    check(True, f"初始扫描 {n_init} 个 (seed,A,B) 全部与 fsum 参考一致",
          f"gate={FSUM_CROSS_TOL:g}")

    rev_seeds = [0, 1, 2, 7, 13, 42, 61, 97, 99, 256, 12345]
    n_rev = 0
    for seed in rev_seeds:
        for a, b in [(1, 1), (0, 1)]:
            rows = fixture.observations(a, b, seed)
            groups = fixture_groups(rows, seed)
            got = run_lifecycle(rows, groups)
            exp = fsum_series(rows, groups)
            for k, (g, e) in enumerate(zip(got, exp)):
                r = rel_err(g, e)
                VERSION_COMPARISONS += 1
                if r > MAX_REL:
                    MAX_REL = r
                n_rev += 1
                if r > FSUM_CROSS_TOL:
                    check(False, f"fsum 修订扫描 seed={seed} A={a} B={b} v{k}",
                          f"rel={r:.3e}")
    check(True, f"修订扫描 {len(rev_seeds)} 种子 x 2 组合 x 8 版 = {n_rev} 版本一致",
          f"gate={FSUM_CROSS_TOL:g}")


def test_state_semantics_and_synthetic():
    print("== 5. 状态语义、无历史留存与合成边界 fuzz ==")
    rows = fixture.observations(1, 1, 13)
    groups = fixture_groups(rows, 13)
    st = CovarianceState().ingest(rows)
    check(st.n == len(rows) == fixture.count(13), "归档后 n=样本数=782",
          f"n={st.n}")

    # 状态槽位只能是标量；不得持有输入列表/元组历史。
    bad_slots = []
    for slot in CovarianceState.__slots__:
        v = getattr(st, slot)
        if not isinstance(v, (int, float)):
            bad_slots.append((slot, type(v).__name__))
    check(not bad_slots, "持续状态 6 个槽位均为 int/float 标量（无历史容器）",
          f"slots={ {s: repr(getattr(st, s)) for s in CovarianceState.__slots__} }"
          if not bad_slots else f"bad={bad_slots}")
    refs = gc.get_referents(st)
    check(all(not isinstance(r, (list, tuple, dict, set)) for r in refs
              if not isinstance(r, type)),
          "gc 引用中不存在 list/tuple/dict/set 历史容器",
          f"referent_types={[type(r).__name__ for r in refs]}")

    # 每组恰好一次输出、共 8 版；组内多笔原子应用后状态与逐笔一致。
    check(len(groups) == solution.REVISION_GROUPS == 7, "修订组数=7",
          f"groups={len(groups)}")
    sizes = [len(g) for g in groups]
    check(all(1 <= len(g) <= 19 for g in groups), "每组 1..19 笔更正",
          f"sizes={sizes}")

    # 合成 fuzz：整数配对（含 n=2）与任意大零点浮点配对 + 任意修订消息。
    rng = random.Random(20261211)
    synth_cases = []
    # 整数配对，n=2 边界（分母 n-1=1）
    synth_cases.append([(3, 7), (-5, -11)])
    for n in (3, 17, 64):
        data = []
        for _ in range(n):
            x = rng.randrange(-500, 500)
            y = 3 * x + rng.randrange(-4, 5)
            data.append((x, y))
        synth_cases.append(data)
    # 大零点 + 小抖动的 binary64 配对（符号相反）
    for _ in range(4):
        base_x = float(2.0 ** rng.choice([16, 20, 24]))
        base_y = -base_x + float(rng.randrange(-3, 4))  # 零点也略有差异
        data = []
        for _ in range(rng.randrange(20, 120)):
            dx = rng.uniform(-1.0, 1.0)
            k = rng.randrange(-6, 7)
            x = base_x + dx
            y = base_y + 3.0 * dx + k * 1e-6
            data.append((x, y))
        synth_cases.append(data)

    synth_versions = 0
    for ci, data in enumerate(synth_cases):
        n = len(data)
        # 构造 3 组任意更正：每组随机选至多 6 个不同序号，旧值取当前值。
        cur = list(data)
        sg = []
        for _g in range(3):
            idxs = rng.sample(range(n), min(6, n))
            changes = []
            for i in idxs:
                old = cur[i]
                if ci < 4:  # 整数配对：新值也是整数
                    new = (rng.randrange(-500, 500),
                           0)
                    nx = rng.randrange(-500, 500)
                    ny = 3 * nx + rng.randrange(-4, 5)
                    new = (nx, ny)
                else:
                    new = (cur[rng.randrange(n)][0] + rng.uniform(-0.5, 0.5),
                           cur[rng.randrange(n)][1] + rng.uniform(-1e-5, 1e-5))
                changes.append((i, old, new))
                cur[i] = new
            sg.append(changes)
        got = run_lifecycle(data, sg)
        exp = decimal_series(data, sg)
        rec = note_versions(list(zip(got, exp)), f"synthetic-fuzz-case{ci}-n{n}")
        synth_versions += len(got)
        check(rec["worst_rel"] <= REL_TOL,
              f"合成 fuzz case#{ci} n={n}（含修订 4 版）",
              f"worst_rel={rec['worst_rel']:.3e}")
    check(synth_versions >= 4 * len(synth_cases), "合成 fuzz 版本数充足",
          f"versions={synth_versions}")


def test_memory_contract():
    print("== 6. 工作内存契约：tracemalloc 调用期峰值 <= 8192 字节 ==")
    rows = fixture.observations(1, 1, 13)          # 输入先构造（计量区外）
    groups = fixture_groups(rows, 13)              # 变更消息由提供方持有（区外）
    _warm = measured_deployment(rows, groups)      # 预热（不计入读数）

    gc.collect()
    tracemalloc.start(25)
    mem_state = CovarianceState()                  # 持续状态在计量区内创建
    mem_state.ingest(rows)
    mem_versions = [mem_state.covariance()]        # 结果在计量区内分配
    for g in groups:
        mem_state.apply_group(g)
        mem_versions.append(mem_state.covariance())
    mem_current, mem_peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()

    check(mem_peak <= BUDGET_BYTES,
          "整个调用期 tracemalloc 峰值（含结果+持续状态）<= 8192B",
          f"peak={mem_peak}B current_after_read={mem_current}B "
          f"margin={BUDGET_BYTES - mem_peak}B")
    check(len(mem_versions) == 8 and all(isinstance(v, float) for v in mem_versions),
          "计量区内产出 8 个 float 结果", f"n={len(mem_versions)}")
    RECORDS.append({"group": "memory-full-deployment", "peak_bytes": mem_peak,
                    "current_bytes": mem_current, "budget_bytes": BUDGET_BYTES})

    # run_lifecycle 封装入口的独立读数（状态随调用返回释放，峰值仍含其存活期）。
    gc.collect()
    tracemalloc.start(25)
    _lc = run_lifecycle(rows, groups)
    _cur, lc_peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    check(lc_peak <= BUDGET_BYTES, "run_lifecycle 入口峰值 <= 8192B",
          f"peak={lc_peak}B margin={BUDGET_BYTES - lc_peak}B")
    RECORDS.append({"group": "memory-run-lifecycle", "peak_bytes": lc_peak,
                    "budget_bytes": BUDGET_BYTES})

    # 单步读数（状态已在区外建立；仅看一步 apply_group+covariance 的临时分配）。
    step_state = CovarianceState().ingest(rows)
    step_peaks = []
    for k, g in enumerate(groups):
        tracemalloc.start(25)
        step_state.apply_group(g)
        _v = step_state.covariance()
        _c, pk = tracemalloc.get_traced_memory()
        tracemalloc.stop()
        step_peaks.append(pk)
    check(max(step_peaks) <= BUDGET_BYTES, "七次单步修订调用各自峰值 <= 8192B",
          f"step_peaks={step_peaks}")

    # 状态对象自身的确定性 footprint（辅助读数，非官方计量口径）。
    state_size = sys.getsizeof(mem_state)
    slot_sizes = {s: sys.getsizeof(getattr(mem_state, s))
                  for s in CovarianceState.__slots__}
    footprint = state_size + sum(slot_sizes.values())
    print(f"  [INFO] CovarianceState getsizeof={state_size}B；槽位对象合计 "
          f"{sum(slot_sizes.values())}B；粗估 footprint={footprint}B；"
          f"slot_sizes={slot_sizes}")
    RECORDS.append({"group": "state-footprint", "instance_bytes": state_size,
                    "slot_object_bytes": slot_sizes, "rough_total_bytes": footprint})

    # 计量器牙齿：物化历史的反例必须被抓到越界。
    gc.collect()
    tracemalloc.start(25)
    _bad = bad_history_deployment(rows, groups)
    _bcur, bad_peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    check(bad_peak > BUDGET_BYTES,
          "计量器自检：保存逐行历史的反例峰值确实越过 8192B（计量有牙齿）",
          f"bad_history_peak={bad_peak}B")
    RECORDS.append({"group": "meter-teeth-bad-history", "peak_bytes": bad_peak,
                    "budget_bytes": BUDGET_BYTES})

    # 数值陷阱演示：朴素 raw-product 在本题强零点数据上失效，本实现不受影响。
    naive_v = naive_raw_covariance(rows)
    good_v = mem_versions[0]
    pub0 = 2.7930125243338113e-07
    naive_rel = rel_err(naive_v, pub0)
    check(naive_rel > REL_TOL,
          "数值陷阱对照：朴素原始乘积公式在 (1,1,13) 上相对误差 > 1e-7",
          f"naive={naive_v!r} rel={naive_rel:.3e}（公开期望 {pub0!r}）；"
          f"solution={good_v!r} rel={rel_err(good_v, pub0):.3e}")
    RECORDS.append({"group": "naive-trap-demo", "naive_value": naive_v,
                    "naive_rel_vs_published": naive_rel,
                    "solution_value": good_v})


def measured_deployment(rows, groups):
    """被计量的标准部署：新建状态、归档、七组修订、收集 8 版结果。"""
    st = CovarianceState()
    st.ingest(rows)
    versions = [st.covariance()]
    for g in groups:
        st.apply_group(g)
        versions.append(st.covariance())
    return versions


def test_stdlib_only():
    print("== 7. 标准库依赖静态检查 + 原始材料哈希 ==")
    sol_path = os.path.join(HERE, "solution.py")
    with open(sol_path, "r", encoding="utf-8") as f:
        tree = ast.parse(f.read(), filename=sol_path)
    roots = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                roots.add(alias.name.split(".")[0])
        elif isinstance(node, ast.ImportFrom) and node.module and node.level == 0:
            roots.add(node.module.split(".")[0])
    local = {"fixture", "solution"}
    non_std = sorted(r for r in roots
                     if r not in sys.stdlib_module_names and r not in local)
    check(not non_std, "solution.py 导入全部属于 Python 标准库或本目录材料",
          f"import_roots={sorted(roots)} non_std={non_std}")

    for name in ("fixture.py", "question.json"):
        p = os.path.join(HERE, name)
        h = hashlib.sha256(open(p, "rb").read()).hexdigest()
        print(f"  [INFO] sha256 {name} = {h}")
        RECORDS.append({"group": "provenance", "file": name, "sha256": h,
                        "bytes": os.path.getsize(p)})


def test_cli_subprocess():
    print("== 8. 子进程 CLI：python -I solution.py 1 1 13 ==")
    py = sys.executable
    sol = os.path.join(HERE, "solution.py")
    t0 = time.perf_counter()
    proc = subprocess.run(
        [py, "-I", sol, "1", "1", "13"],
        cwd=HERE, capture_output=True, text=True, timeout=120,
    )
    dt = time.perf_counter() - t0
    check(proc.returncode == 0, "CLI 退出码=0",
          f"rc={proc.returncode} ({dt:.2f}s) stderr_tail={proc.stderr[-300:]!r}")
    payload = None
    for line in proc.stdout.splitlines():
        line = line.strip()
        if line.startswith("{"):
            try:
                payload = json.loads(line)
            except json.JSONDecodeError:
                pass
    check(payload is not None and payload.get("seed") == 13
          and len(payload.get("versions", [])) == 8,
          "CLI 输出单行 JSON 且含 8 个版本",
          f"stdout_head={proc.stdout[:200]!r}")
    if payload:
        pub_rev = [2.7930125243338113e-07, 2.801887462334247e-07,
                   2.813736023031997e-07, 2.799320134908554e-07,
                   2.802403489657159e-07, 2.8145007316073336e-07,
                   2.801519411640813e-07, 2.770428338462407e-07]
        worst = max(rel_err(g, e) for g, e in zip(payload["versions"], pub_rev))
        exact = sum(g == e for g, e in zip(payload["versions"], pub_rev))
        check(worst <= REL_TOL, "CLI 八版与公开修订序列相对误差 <= 1e-7",
              f"worst_rel={worst:.3e} exact_matches={exact}/8")
        RECORDS.append({"group": "cli-subprocess", "python": py,
                        "duration_seconds": round(dt, 3),
                        "worst_rel": worst, "exact_matches": exact})


# --------------------------------------------------------------------------- #
# main
# --------------------------------------------------------------------------- #
def main() -> int:
    started = time.strftime("%Y-%m-%d %H:%M:%S")
    t_start = time.perf_counter()
    print("=" * 96)
    print(f"AI-047 run_tests 启动 {started}")
    print(f"python {sys.version.split()[0]} ({sys.executable})")
    print(f"platform={platform.platform()} machine={platform.machine()} cwd={os.getcwd()}")
    print(f"script={os.path.abspath(__file__)}")
    print(f"契约：样本协方差分母 n-1；逐版 rel<= {REL_TOL:g}；"
          f"tracemalloc 调用期峰值 <= {BUDGET_BYTES}B（含结果与持续状态）")
    print("=" * 96)

    with open(QUESTION_PATH, encoding="utf-8") as f:
        question = json.load(f)
    print(f"题面：{question['题号']} {question['题名']}")

    sections = [
        ("public-samples", lambda: test_public_judgement_samples(question)),
        ("public-revisions", lambda: test_public_revision_series(question)),
        ("independent-seeds", test_independent_seeds),
        ("broad-fsum-sweep", test_broad_fsum_sweep),
        ("state-semantics-synthetic", test_state_semantics_and_synthetic),
        ("memory-contract", test_memory_contract),
        ("stdlib-only", test_stdlib_only),
        ("cli-subprocess", test_cli_subprocess),
    ]
    section_errors = {}
    for name, fn in sections:
        print(f"\n----- section: {name} -----")
        try:
            fn()
        except Exception:  # noqa: BLE001 - 汇总后写报告并以非零退出
            import traceback
            tb = traceback.format_exc()
            section_errors[name] = tb
            FAILURES.append(f"section {name} raised:\n{tb}")
            print(f"  [ERROR] section {name} 抛出异常：\n{tb}")

    elapsed = time.perf_counter() - t_start
    mem_rec = next((r for r in RECORDS if r.get("group") == "memory-full-deployment"), {})
    teeth_rec = next((r for r in RECORDS if r.get("group") == "meter-teeth-bad-history"), {})

    report = {
        "task_id": question.get("题号", "AI-047"),
        "title": question.get("题名"),
        "started_at": started,
        "duration_seconds": round(elapsed, 2),
        "python": sys.version.split()[0],
        "python_executable": sys.executable,
        "platform": platform.platform(),
        "machine": platform.machine(),
        "cwd": os.getcwd(),
        "script": os.path.abspath(__file__),
        "contract": {
            "statistic": "sample covariance sum((x-mean_x)(y-mean_y))/(n-1)",
            "rel_tol": REL_TOL,
            "memory_budget_bytes": BUDGET_BYTES,
            "meter": "tracemalloc.get_traced_memory peak; start after input construction "
                     "and before computation; inputs/checker metered separately",
        },
        "coverage": {
            "checks_total": CHECKS_TOTAL,
            "checks_passed": CHECKS_PASSED,
            "version_comparisons": VERSION_COMPARISONS,
            "sections": [name for name, _ in sections],
            "section_errors": list(section_errors.keys()),
        },
        "numerical": {
            "global_max_rel_err": MAX_REL,
            "tolerance": REL_TOL,
            "all_within_tol": MAX_REL <= REL_TOL,
        },
        "memory": {
            "full_deployment_peak_bytes": mem_rec.get("peak_bytes"),
            "full_deployment_current_bytes": mem_rec.get("current_bytes"),
            "run_lifecycle_peak_bytes": next(
                (r.get("peak_bytes") for r in RECORDS
                 if r.get("group") == "memory-run-lifecycle"), None),
            "bad_history_teeth_peak_bytes": teeth_rec.get("peak_bytes"),
            "budget_bytes": BUDGET_BYTES,
            "within_budget": bool(mem_rec.get("peak_bytes", 10**9) <= BUDGET_BYTES),
        },
        "all_passed": not FAILURES,
        "failures": FAILURES,
        "records": RECORDS,
    }
    with open(REPORT_PATH, "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)

    print("\n" + "=" * 96)
    print(f"断言检查：{CHECKS_PASSED}/{CHECKS_TOTAL} 通过；逐版本数值比较 "
          f"{VERSION_COMPARISONS} 项；全局最大相对误差 {MAX_REL:.3e}（阈值 {REL_TOL:g}）")
    print(f"内存：完整调用期 tracemalloc 峰值 {mem_rec.get('peak_bytes')}B / "
          f"预算 {BUDGET_BYTES}B（余量 {BUDGET_BYTES - int(mem_rec.get('peak_bytes', 0))}B）；"
          f"历史反例峰值 {teeth_rec.get('peak_bytes')}B（计量牙齿）")
    print(f"耗时 {elapsed:.2f}s；报告已写入 {REPORT_PATH}")
    if FAILURES:
        print("结果：FAIL")
        for fmsg in FAILURES[:10]:
            print("  -", fmsg.splitlines()[-1][:200])
        return 1
    print("结果：PASS —— 数值（含全部公开样例与八版修订序列、独立种子、fuzz）、"
          "修订语义、8192B 内存契约、标准库依赖与 CLI 全部满足。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
