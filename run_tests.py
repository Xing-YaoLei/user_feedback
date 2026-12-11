"""本题本地测试入口：正确性、有限性、相对误差与计时预算。

用指定解释器、固定单线程运行：

    /Users/.../runtime/bin/python -I run_tests.py

检查项
------
1. 手工小例：可枚举的 Bernoulli 组合，逐项核对对数概率。
2. 随题夹具对拍：tier 0（n=34）与 tier 1/2（n=1150）在多个种子下，
   与 S06.fixture 的 65 位 Decimal 参考实现比较，相对误差 ≤ 1e-9。
3. 公开样例预览：tier 0 / seed 17 的四项输出与 question.json 一致。
4. 不同概率混排与极端概率（含 0、1、1e-300、1-1e-16）：真实概率为正时
   输出必须有限，且对拍 Decimal 参考；不可能的计数允许 -inf 且不得出现 NaN。
5. 计时预算：输入已驻留内存，含准备与结果组装，重复运行取中位数，
   快速路径耗时必须不超过 Decimal 基线的 1/3。

全部通过时退出码为 0。
"""

from __future__ import annotations

import json
import math
import os
import statistics
import sys
import time
import warnings
from decimal import Decimal, localcontext
from pathlib import Path

# 固定单线程（须在 import numpy 前设置）
for _v in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS",
           "NUMEXPR_NUM_THREADS", "VECLIB_MAXIMUM_THREADS"):
    os.environ.setdefault(_v, "1")

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import S06  # 随题基线：可重放输入与 Decimal 参考
from solution import poisson_binomial_logpmf

REL_TOL = 1e-9
BUDGET_RATIO = 1.0 / 3.0
PASS, FAIL = "PASS", "FAIL"
results: list[tuple[str, bool, str]] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    results.append((name, bool(ok), detail))
    print(f"[{PASS if ok else FAIL}] {name}" + (f" — {detail}" if detail else ""))


def decimal_reference(p, ks):
    """与 S06.fixture.ref 完全相同的 65 位 Decimal 递推。"""
    with localcontext() as ctx:
        ctx.prec = 65
        d = [Decimal(1)] + [Decimal(0)] * max(ks)
        for x in p:
            a = Decimal.from_float(float(x))
            d = [v * (1 - a) + (d[j - 1] * a if j else 0)
                 for j, v in enumerate(d)]
        return [float(d[j].ln()) for j in ks]


def relerr(got, ref):
    out = []
    for g, r in zip(got, ref):
        if not math.isfinite(r):
            continue
        out.append(abs(g - r) / abs(r))
    return max(out) if out else 0.0


# ---------------------------------------------------------------- 1) 手工小例
def enumerate_logpmf(p, ks):
    n = len(p)
    acc = [0.0] * (max(ks) + 1)
    for mask in range(1 << n):
        prob = 1.0
        hits = 0
        for i, pi in enumerate(p):
            if (mask >> i) & 1:
                prob *= pi
                hits += 1
            else:
                prob *= 1.0 - pi
        acc[hits] += prob
    return [math.log(acc[k]) for k in ks]


small_p = [0.1, 0.4, 0.7, 0.55]
small_ks = (0, 1, 2, 3, 4)
small_got = poisson_binomial_logpmf(np.asarray(small_p), small_ks)
small_ref = enumerate_logpmf(small_p, small_ks)
check("手工小例：4 事件全计数对拍枚举",
      all(abs(a - b) <= 1e-12 for a, b in zip(small_got, small_ref)),
      f"got={[round(v, 10) for v in small_got]}")

# 单项整数 ks 接口
single = poisson_binomial_logpmf(np.asarray(small_p), 2)
check("整数 ks 标量接口", len(single) == 1 and abs(single[0] - small_ref[2]) <= 1e-12,
      f"got={single}")

# ------------------------------------------------ 2) 随题夹具多种子对拍参考
for tier, n in ((0, 34), (1, 1150), (2, 1150)):
    for seed in (1, 17, 42, 123, 777):
        data, ref_fn = S06.fixture(np.random.default_rng(seed), tier)
        p, ks = data["p"], tuple(data["ks"])
        ref = ref_fn()
        with warnings.catch_warnings():
            warnings.simplefilter("error", RuntimeWarning)
            got = poisson_binomial_logpmf(p, ks)
        err = relerr(got, ref)
        finite = all(math.isfinite(v) for v in got)
        check(f"tier={tier} n={n} seed={seed} 对拍 Decimal 参考",
              err <= REL_TOL and finite,
              f"max relerr={err:.3e} finite={finite}")

# ------------------------------------------------ 3) 公开样例预览值
data0, _ = S06.fixture(np.random.default_rng(17), 0)
preview = poisson_binomial_logpmf(data0["p"], tuple(data0["ks"]))
expected_preview = [-13.001537585589363, -5.542073877987533,
                    -2.643968134410832, -2.122662665162212]
check("公开样例四项预览",
      all(abs(a - b) <= 1e-12 for a, b in zip(preview, expected_preview)),
      f"got={preview}")

# --------------------------------- 4) 混排 / 极端概率下的有限性与对拍
rng = np.random.default_rng(2026)
extreme_cases = {
    "含 p=1 与 p=0": np.concatenate([
        rng.uniform(0.87, 0.98, 40), [1.0, 1.0, 1.0, 0.0, 0.0]]),
    "含次正规极小概率": np.concatenate([
        rng.uniform(0.2, 0.8, 30), [1e-300, 5e-320, 1e-16]]),
    "含 1-1e-16": np.concatenate([
        rng.uniform(0.9, 0.99, 60), [1.0 - 1e-16, 1.0]]),
    "全 0.5 混排": np.full(60, 0.5),
    "极宽跨度 [1e-12, 1-1e-12]": np.concatenate([
        rng.uniform(1e-12, 1e-9, 30), rng.uniform(1 - 1e-9, 1 - 1e-12, 30)]),
}
for label, pp in extreme_cases.items():
    ks = (4, 9, 13, 18)
    ref = decimal_reference(pp, ks)
    got = poisson_binomial_logpmf(pp, ks)
    no_nan = not any(math.isnan(v) for v in got)
    err = relerr(got, ref)
    # 参考为有限的项，快速实现也必须有限
    finite_ok = all(math.isfinite(g) for g, r in zip(got, ref) if math.isfinite(r))
    check(f"极端混排「{label}」有限且达标",
          no_nan and finite_ok and err <= REL_TOL,
          f"relerr={err:.3e} finite_ok={finite_ok}")

# 不可能计数：n=203 全为 1，4/9/13/18 次命中不可能，应为 -inf 而非 NaN
all_ones = np.ones(203)
got_ones = poisson_binomial_logpmf(all_ones, (4, 9, 13, 18))
check("全必然事件：低计数不可能 => -inf 且无 NaN",
      all(v == -np.inf for v in got_ones),
      f"got={got_ones}")

# 全必然事件但目标计数等于事件数 => log P = 0
got_exact = poisson_binomial_logpmf(np.ones(5), (5,))
check("全必然事件且 k=n => log P = 0", got_exact == [0.0], f"got={got_exact}")

# 不可能计数：全零事件，任何 k≥1 为 -inf；k=0 为 0
got_zeros = poisson_binomial_logpmf(np.zeros(8), (0, 4))
check("全零事件：k=0 => 0，k=4 => -inf",
      got_zeros == [0.0, -np.inf], f"got={got_zeros}")

# 概率越界拦截
try:
    poisson_binomial_logpmf(np.asarray([0.5, 1.2]), (1,))
    check("越界概率抛 ValueError", False, "未抛异常")
except ValueError:
    check("越界概率抛 ValueError", True)

# 空事件集
check("空事件集 k=0 => 0.0", poisson_binomial_logpmf(np.asarray([]), (0,)) == [0.0])
check("空事件集 k=1 => -inf", poisson_binomial_logpmf(np.asarray([]), (1,)) == [-np.inf])

# ------------------------------------------------------- 5) 计时预算
def _median_ms(fn, args, repeats, warmup=25):
    for _ in range(warmup):
        fn(*args)
    samples = []
    for _ in range(repeats):
        t0 = time.perf_counter_ns()
        fn(*args)
        samples.append((time.perf_counter_ns() - t0) / 1e6)
    return statistics.median(samples)


data1, ref_fn1 = S06.fixture(np.random.default_rng(17), 1)
p1, ks1 = data1["p"], tuple(data1["ks"])
fast_ms = _median_ms(poisson_binomial_logpmf, (p1, ks1), repeats=201)
base_ms = _median_ms(ref_fn1, (), repeats=31)
ratio = fast_ms / base_ms
check("计时预算：快速路径 <= 基线 1/3", ratio <= BUDGET_RATIO,
      f"fast={fast_ms:.4f} ms baseline={base_ms:.4f} ms "
      f"ratio={ratio:.4f} speedup={1 / ratio:.2f}x")

# ------------------------------------------------------------------- 汇总
failed = [r for r in results if not r[1]]
print(json.dumps({"total": len(results), "failed": len(failed),
                  "threads_env": {k: os.environ.get(k) for k in
                                  ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS",
                                   "MKL_NUM_THREADS")}},
                 ensure_ascii=False))
sys.exit(1 if failed else 0)
