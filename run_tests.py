"""本地测试入口：正确性逐项校验 + 大档性能比（参考逐条实现 vs 向量化实现）。

用题面指定解释器运行：
    /Users/.../runtime/bin/python -I run_tests.py
计时规则遵循 question.json：输入已驻留内存时开始计时，包含准备与结果组装，
重复运行取中位数；单线程（torch.set_num_threads(1)）。
"""

import statistics
import sys
from pathlib import Path
from time import perf_counter_ns

import torch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import B06
from solution import solve

torch.set_num_threads(1)

FAILURES = []


def check(name, cond, detail=""):
    status = "PASS" if cond else "FAIL"
    print(f"[{status}] {name}" + (f" :: {detail}" if detail and not cond else ""))
    if not cond:
        FAILURES.append(name)


def reference_impl(index, credit, reset, w):
    """B06.py 参考逻辑的独立本地复现，用于手工用例对账。"""
    out = []
    for ids, amounts, flags in zip(index.tolist(), credit.tolist(), reset.tolist()):
        row = [0] * w
        for x, y, r in zip(ids, amounts, flags):
            if x >= 0:
                row[x] = 0 if r else row[x] + y
        out.append(row)
    return torch.tensor(out)


# ---------- 1. 对所有档位 / 多个种子与 B06 参考结果逐项比对 ----------
for tier, (n, k, w) in ((0, (5, 11, 6)), (1, (340, 197, 31)), (2, (340, 197, 31))):
    for seed in (1, 2, 3, 17, 42, 99, 2024):
        data, ref = B06.fixture(seed, tier)
        expected = ref()
        got = solve(data["index"], data["credit"], data["reset"], w)
        check(
            f"tier={tier} seed={seed} exact match",
            got.dtype == expected.dtype
            and got.shape == expected.shape
            and torch.equal(got, expected),
            f"mismatches={int((got != expected).sum())}",
        )

# ---------- 2. 手工对抗用例：负桶、同桶反复重置、重置后仅负增量、全无效 ----------
cases = [
    # 0 号桶：先 +5，重置，再 +7 => 7；1 号桶：-2 后重置 => 0；
    # 负桶号记录（含 reset）必须完全无副作用。
    dict(
        index=[[0, -1, 1, 0, -2, 1, 0]],
        credit=[[5, 999, -2, 7, -999, 30, 10]],
        reset=[[False, True, False, True, False, True, False]],
        w=3,
        expect=[[10, 0, 0]],
    ),
    # 同一桶连续两次重置，只保留第二次之后的增量。
    dict(
        index=[[2, 2, 2, 2, 2]],
        credit=[[100, 1, 2, 3, 4]],
        reset=[[False, True, True, False, False]],
        w=4,
        expect=[[0, 0, 7, 0]],
    ),
    # 全是无效桶号 / 全是重置：输出全零。
    dict(
        index=[[-1, -2, -1], [0, 0, 1]],
        credit=[[10, 20, 30], [-5, -7, 8]],
        reset=[[False, False, True], [True, True, True]],
        w=2,
        expect=[[0, 0], [0, 0]],
    ),
    # 无任何重置：与普通带掩码分组求和一致。
    dict(
        index=[[0, 1, 0, 1, -1]],
        credit=[[1, 2, 3, -4, 77]],
        reset=[[False] * 5],
        w=2,
        expect=[[4, -2]],
    ),
]
for i, c in enumerate(cases):
    idx = torch.tensor(c["index"], dtype=torch.long)
    cre = torch.tensor(c["credit"], dtype=torch.long)
    rst = torch.tensor(c["reset"], dtype=torch.bool)
    got = solve(idx, cre, rst, c["w"])
    exp = torch.tensor(c["expect"], dtype=torch.long)
    check(f"adversarial case {i} exact match", torch.equal(got, exp), f"got={got.tolist()}")
    ref_got = reference_impl(idx, cre, rst, c["w"])
    check(f"adversarial case {i} matches independent reference", torch.equal(got, ref_got))

# ---------- 3. 样例预览（question.json 的随题样例，tier 0 / seed 17 前 12 项） ----------
data, ref = B06.fixture(17, 0)
preview = solve(data["index"], data["credit"], data["reset"], data["w"]).ravel()[:12].tolist()
expected_preview = [0.0, 0.0, 94.0, -23.0, 10.0, 0.0, -34.0, 0.0, -22.0, 0.0, -6.0, 87.0]
check("question.json 结果预览一致", [float(v) for v in preview] == expected_preview, str(preview))

# ---------- 4. 大档性能比：输入驻留后计时，中位数，阈值 1/10 ----------
data, ref = B06.fixture(17, 1)
index, credit, reset, w = data["index"], data["credit"], data["reset"], data["w"]
assert torch.equal(solve(index, credit, reset, w), ref())  # 计时前先确认同用例结果一致

REPEATS = 21
ref_times, fast_times = [], []
for _ in range(REPEATS):
    t0 = perf_counter_ns()
    ref()
    ref_times.append((perf_counter_ns() - t0) / 1e6)

    t0 = perf_counter_ns()
    solve(index, credit, reset, w)
    fast_times.append((perf_counter_ns() - t0) / 1e6)

ref_med = statistics.median(ref_times)
fast_med = statistics.median(fast_times)
ratio = fast_med / ref_med
print(
    f"\n大档(340x197, 31桶) 中位数耗时: 参考={ref_med:.4f} ms  "
    f"向量化={fast_med:.4f} ms  比值={ratio:.4f} (要求 <= 0.1)"
)
check("性能：向量化耗时不超过逐条参考的十分之一", ratio <= 0.1, f"ratio={ratio:.4f}")

print("\n" + ("全部通过" if not FAILURES else f"失败项: {FAILURES}"))
sys.exit(1 if FAILURES else 0)
