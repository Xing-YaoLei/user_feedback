#!/usr/bin/env python3
"""本题本地测试入口：核对公开样例、更正序列、独立高精度参照与资源读数。

用法（指定解释器）：
    /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python run_tests.py

判据：
  * 每组（不分种子求平均）相对误差 <= 1e-7；
  * 从构造输入之后、进入计算之前的 tracemalloc 额外分配峰值 <= 8192 字节，
    包含返回值与持续状态；参照/验算器与 tracemalloc 分开计量。
"""

import decimal
import hashlib
import math
import os
import sys
import tracemalloc

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import fixture  # noqa: E402
import solution  # noqa: E402
from decimal import Decimal as D  # noqa: E402

TOLERANCE = 1e-7
MEMORY_LIMIT = 8192
decimal.getcontext().prec = 120

RESULTS = []


def record(name, ok, detail):
    RESULTS.append((name, ok, detail))
    print(("[PASS] " if ok else "[FAIL] ") + name + " :: " + detail)


# --------------------------------------------------------------------------
# 独立高精度参照（Decimal，精确二进制值，与 solution 的实现无关）
# --------------------------------------------------------------------------

def exact_probability(probabilities):
    """用 Decimal 精确计算 1 - prod(1-p)，作为独立参照。"""
    product = D(1)
    for p in probabilities:
        product *= D(1) - D.from_float(float(p))
    return D(1) - product


def rel_error(got, expected):
    got = float(got)
    expected = float(expected)
    if expected == 0.0:
        return abs(got)
    return abs(got - expected) / abs(expected)


# --------------------------------------------------------------------------
# 1. 公开判定样例
# --------------------------------------------------------------------------

SAMPLES = [
    ((0, 0, 13), 0.9999944497288206),
    ((1, 0, 13), 2.8572935834194667e-06),
    ((0, 1, 13), 7.143241600110893e-07),
    ((1, 1, 13), 1.7030821197748452e-13),
    ((1, 1, 61), 1.6547874182036593e-13),
    ((1, 1, 97), 1.7158496845580325e-13),
]


def test_public_samples():
    for (a, b, seed), expected in SAMPLES:
        xs = fixture.observations(a, b, seed)
        got = solution.overall_probability(xs)
        err = rel_error(got, expected)
        record(
            "公开样例 observations(%d,%d,%d) n=%d" % (a, b, seed, len(xs)),
            err <= TOLERANCE,
            "got=%r expected=%r relerr=%.3e" % (got, expected, err),
        )


# --------------------------------------------------------------------------
# 2. 修订发布序列（种子 13，八次输出：原始 + 七组更正）
# --------------------------------------------------------------------------

PUBLISHED_SEED13 = [
    1.7030821197748452e-13,
    1.702527008262533e-13,
    1.711963903971845e-13,
    1.7097434579225952e-13,
    1.7097434579225952e-13,
    1.6997514507009705e-13,
    1.695865670114783e-13,
    1.6969758931394081e-13,
]


def test_revision_publication(seed=13):
    xs = fixture.observations(1, 1, seed)
    window = solution.ProbabilityWindow(xs)
    outputs = [window.probability]
    for batch in fixture.revisions(xs, seed):
        outputs.append(window.apply_revisions(batch))
    ok = len(outputs) == len(PUBLISHED_SEED13)
    worst = 0.0
    for k, (got, expected) in enumerate(zip(outputs, PUBLISHED_SEED13)):
        err = rel_error(got, expected)
        worst = max(worst, err)
        ok = ok and err <= TOLERANCE
    record(
        "修订发布序列 seed=13（原始+7 组，逐组比较）",
        ok,
        "n_outputs=%d worst_relerr=%.3e outputs=%r"
        % (len(outputs), worst, [repr(x) for x in outputs]),
    )


# --------------------------------------------------------------------------
# 3. 跨种子独立参照核对（逐组，不取平均）
# --------------------------------------------------------------------------

def test_cross_seed_reference(seeds=range(0, 40)):
    worst = 0.0
    worst_tag = None
    checked = 0
    ok = True
    for seed in seeds:
        for a in (0, 1):
            for b in (0, 1):
                xs = fixture.observations(a, b, seed)
                window = solution.ProbabilityWindow(xs)
                current = list(xs)  # 验算器自己持有的副本，与 solution 分开
                got = window.probability
                ref = exact_probability(current)
                err = rel_error(got, ref)
                checked += 1
                if err > worst:
                    worst, worst_tag = err, (seed, a, b, "initial")
                ok = ok and err <= TOLERANCE
                for k, batch in enumerate(fixture.revisions(xs, seed)):
                    got = window.apply_revisions(batch)
                    for index, old, new in batch:
                        current[index] = new
                    ref = exact_probability(current)
                    err = rel_error(got, ref)
                    checked += 1
                    if err > worst:
                        worst, worst_tag = err, (seed, a, b, k)
                    ok = ok and err <= TOLERANCE
    record(
        "跨种子独立 Decimal 参照（%d 个种子 x 4 组 x 8 次输出）" % len(list(seeds)),
        ok,
        "compared=%d worst_relerr=%.3e at %r" % (checked, worst, worst_tag),
    )


# --------------------------------------------------------------------------
# 4. 小概率陷阱：新增合法间隔必须改变结果
# --------------------------------------------------------------------------

def test_tiny_probability_trap():
    tiny = 2.0 ** -54  # 1.0 - tiny == 1.0 in binary64
    xs = [tiny] * 500
    naive = 1.0 - math.prod(1.0 - p for p in xs)  # 朴素做法：恒为 0
    got = solution.overall_probability(xs)
    ref = exact_probability(xs)
    err = rel_error(got, ref)
    grew = solution.overall_probability(xs + [tiny]) > got
    record(
        "小概率间隔（p=2**-54，n=500）",
        err <= TOLERANCE and naive == 0.0 and grew and got > 0.0,
        "naive=%r solution=%r ref_relerr=%.3e append_changes_result=%s"
        % (naive, got, err, grew),
    )


# --------------------------------------------------------------------------
# 5. 更正原子性与边界
# --------------------------------------------------------------------------

def test_revision_atomicity():
    xs = fixture.observations(1, 1, 13)
    window = solution.ProbabilityWindow(xs)
    before = window.probability
    # 过期的旧观测：整批不生效
    stale = [(3, window[3] + 1e-12, 1e-9)]
    raised = False
    try:
        window.apply_revisions(stale)
    except solution.StaleRevisionError:
        raised = True
    unchanged = window.probability == before and window[3] == xs[3]
    record(
        "过期更正整批拒绝且状态不变",
        raised and unchanged,
        "raised=%s state_unchanged=%s" % (raised, unchanged),
    )

    # 越界序号
    raised = False
    try:
        window.apply_revisions([(len(xs), xs[0], xs[0])])
    except ValueError:
        raised = True
    record("越界序号拒绝", raised and window.probability == before, "raised=%s" % raised)

    # 非法新观测
    raised = False
    try:
        window.apply_revisions([(0, window[0], -0.5)])
    except ValueError:
        raised = True
    record("非法新观测拒绝", raised and window.probability == before, "raised=%s" % raised)

    # 同批多次修改同一下标，按顺序生效
    i = 5
    w2 = solution.ProbabilityWindow(xs)
    batch = [(i, w2[i], 0.5), (i, 0.5, 0.25)]
    got = w2.apply_revisions(batch)
    manual = list(xs)
    manual[i] = 0.25
    err = rel_error(got, exact_probability(manual))
    record(
        "同批重复下标按给定顺序生效",
        err <= TOLERANCE and w2[i] == 0.25,
        "got=%r ref_relerr=%.3e stored=%r" % (got, err, w2[i]),
    )

    # p=1 与 p=0 边界
    w3 = solution.ProbabilityWindow([0.0, 0.5, 0.0])
    p1 = w3.probability
    p2 = w3.apply_revisions([(1, 0.5, 1.0)])
    p3 = w3.apply_revisions([(1, 1.0, 0.0)])
    ok = p1 == 0.5 and p2 == 1.0 and p3 == 0.0
    record("p=0/p=1 边界", ok, "p1=%r p2=%r p3=%r" % (p1, p2, p3))


def test_no_history_reread():
    """初次归档后销毁调用方输入，更正后结果仍与高精度参照一致。"""
    xs = fixture.observations(1, 1, 13)
    mirror = list(xs)  # 验算器独立副本
    window = solution.ProbabilityWindow(xs)
    for i in range(len(xs)):
        xs[i] = float("nan")  # 历史输入被破坏/不可再读
    del xs
    got = window.probability
    ref = exact_probability(mirror)
    initial_err = rel_error(got, ref)
    worst = 0.0
    for batch in fixture.revisions(mirror, 13):
        got = window.apply_revisions(batch)
        for index, old, new in batch:
            mirror[index] = new
        worst = max(worst, rel_error(got, exact_probability(mirror)))
    record(
        "归档后不重读历史输入",
        initial_err <= TOLERANCE and worst <= TOLERANCE,
        "initial_relerr=%.3e revision_worst_relerr=%.3e" % (initial_err, worst),
    )


# --------------------------------------------------------------------------
# 6. 资源读数：tracemalloc 在构造输入之后、进入计算之前开始
# --------------------------------------------------------------------------

def traced_peak(fn):
    """返回 (结果, 额外分配峰值字节数)，含返回值与持续状态。"""
    tracemalloc.start()
    try:
        value = fn()
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    return value, peak


def test_memory(path="full"):
    """tracemalloc 从构造输入之后、进入计算之前开始；输入与验算器不计量。"""
    cases = []
    for seed in range(19):  # 覆盖 count(seed)=769..787 的全部长度
        for a in (0, 1):
            for b in (0, 1):
                cases.append((a, b, seed))

    worst = 0
    worst_tag = None
    ok = True
    sizes = set()
    for a, b, seed in cases:
        xs = fixture.observations(a, b, seed)  # 输入在计量区之外构造
        batches = [list(batch) for batch in fixture.revisions(xs, seed)]
        sizes.add(len(xs))
        if path == "initial":
            def run():
                window = solution.ProbabilityWindow(xs)
                return (window.probability, len(window))
        else:
            def run():
                window = solution.ProbabilityWindow(xs)
                values = [window.probability]
                for batch in batches:
                    values.append(window.apply_revisions(batch))
                return (values, len(window))
        result, peak = traced_peak(run)
        if peak > worst:
            worst, worst_tag = peak, (a, b, seed, len(xs))
        ok = ok and peak <= MEMORY_LIMIT
    record(
        "tracemalloc 峰值（%s 路径，n=%d..%d，1 个窗口 + 7 组更正）"
        % (path, min(sizes), max(sizes)),
        ok,
        "limit=%d worst_peak=%dB at (a,b,seed,n)=%r" % (MEMORY_LIMIT, worst, worst_tag),
    )


def test_state_footprint():
    """仅持续状态（不含返回值与临时分配）的字节数。"""
    xs = fixture.observations(0, 0, 18)  # n=787，最大长度
    window = solution.ProbabilityWindow(xs)
    footprint = sys.getsizeof(window) + sys.getsizeof(window._p)
    record(
        "持续状态字节数（n=%d）" % len(xs),
        footprint <= MEMORY_LIMIT,
        "sizeof(window)+sizeof(array)=%d+%d=%dB (binary64 载荷 %d 字节)"
        % (sys.getsizeof(window), sys.getsizeof(window._p), footprint, 8 * len(xs)),
    )


# --------------------------------------------------------------------------
# 7. 输入材料与状态规模
# --------------------------------------------------------------------------

def test_fixture_integrity():
    expected_fixture = "edbcebe192285b549a627226ccdbfa5205c3dc631f8a9fe23d8d95ada6b02f53"
    with open(os.path.join(HERE, "fixture.py"), "rb") as handle:
        digest = hashlib.sha256(handle.read()).hexdigest()
    record(
        "fixture.py 保持原样",
        digest == expected_fixture,
        "sha256=%s" % digest,
    )


def main():
    print("python:", sys.version.split()[0], sys.executable)
    test_fixture_integrity()
    test_public_samples()
    test_revision_publication()
    test_cross_seed_reference()
    test_tiny_probability_trap()
    test_revision_atomicity()
    test_no_history_reread()
    test_memory("initial")
    test_memory("full")
    test_state_footprint()

    failed = [name for name, ok, _ in RESULTS if not ok]
    print("\n%d/%d checks passed" % (len(RESULTS) - len(failed), len(RESULTS)))
    if failed:
        for name in failed:
            print("FAILED:", name)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
