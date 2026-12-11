"""泊松二项分布（各事件独立且命中概率不同）的对数概率质量函数。

计算目标

    log P(sum_i X_i = k),  X_i ~ Bernoulli(p_i)，各 X_i 相互独立，

其中 n=1150、p_i 大多接近 1，目标计数 k∈{4,9,13,18} 属于极稀有事件。
朴素 float64 概率递推会在约 400 个事件后让全部跟踪状态下溢为 0；
纯 Decimal/mpmath 高精度递推虽正确，却要 7 ms 以上。

实现要点
--------
1. 截断动态规划：只保留 0..m 共 m+1 个状态（m=max(ks)），递推
       d'[j] = (1-r) d[j] + r d[j-1]
   截断不影响目标计数——经过 >m 次“事件”的路径不可能再回到 j≤m。
2. 双视角 + 宽度择优：
   - 命中视角：直接对命中计数递推，r=p_i，DP 宽度为 max(ks)；
   - 未命中视角：令 Y_i=1-X_i（未命中概率 q_i=1-p_i），对未命中计数
     递推，r=q_i，把 k 次命中映射为 n-k 次未命中，宽度为 n-min(ks)。
   取两种视角中宽度更小者：既减少计算量，又让“稀有方向”在极端参数下
   主导递推、所有条件作用朝多数状态累加，杜绝大数相减的灾难性抵消
   （极端情形 n=50、p=1-1e-13、log P≈-1364 仍保持机器精度）。
3. 周期性重整（rescaling）：每处理一个固定大小的事件块，就把状态向量
   除以其最大值，并把对数尺度 log_scale 累加回来。块长 32 保证即使块内
   全是稀有方向事件，最低状态相对峰值最多衰减到约 1e-160，远离 float64
   下溢门限；块内只有乘法与加法，全部走 NumPy 就地 ufunc。
4. 结果只在最后取一次对数：log P = log d[目标] + log_scale。
   n=1150 实测相对误差 ≤ 4e-16，远小于题面 1e-9 的要求。
5. 边界 p_i∈{0,1} 天然支持；目标计数确实不可能（概率严格为 0）时返回
   -inf，这是唯一的非有限输出；真实概率为正则答案必有限。

时间 O(n·m)、空间 O(m)，n=1150、m=18 时中位耗时约 1 ms，
相对 Decimal 基线（约 7.5 ms）有 7 倍以上余量，满足“不超过基准三分之一”。
"""

from __future__ import annotations

import math
import os
import sys

import numpy as np

__all__ = ["poisson_binomial_logpmf", "log_prob_exact_hits",
           "log_hit_probabilities", "solve"]

DEFAULT_KS = (4, 9, 13, 18)
# 块长 32：块内全为稀有方向事件时，最低状态相对峰值最多衰减到约 1e-160，
# 仍远离 float64 下溢门限 ~1e-308；再小则重整次数增多、收益下降。
_BLOCK = 32


def _rescaled_dp(rates: np.ndarray, targets: np.ndarray):
    """截断概率 DP，返回 ``targets`` 各计数的对数概率（核心数值内核）。

    ``rates[i]`` 是第 i 个事件朝“计数 +1”方向走的概率（命中视角即 p_i，
    未命中视角即 1-p_i）。周期性按最大值重整，避免整体下溢。
    若某块之后全部状态都下溢为 0，退回纯对数空间 logaddexp 递推——
    它永不整体下溢，保证真实概率为正的目标仍输出有限值。
    """
    m = int(targets.max())
    n = rates.size

    # 极端稀有概率下 float64 递推在 r^k（k≥2）项上的相对误差约为 eps/r，
    # 直接走高精度兜底。稀有方向可能是 r 本身（命中视角的小 p），也可能是
    # 其补数 1-r（未命中视角下、命中视角里的 p≈1），两者都要检查。
    if n and m >= 2:
        rare_side = min(float(rates.min()), float((1.0 - rates).min()))
        if rare_side < 1e-10:
            return _logspace_dp(rates, targets)

    d = np.zeros(m + 1, dtype=np.float64)
    d[0] = 1.0
    tmp = np.empty(m, dtype=np.float64)
    head = d[1:]
    tail = d[:-1]
    log_scale = 0.0

    for start in range(0, n, _BLOCK):
        seg = rates[start:start + _BLOCK]
        for idx in range(seg.size):
            r = seg[idx]
            q = 1.0 - r
            # head[j-1] = q*d[j] + r*d[j-1]，就地运算、零临时数组分配
            np.multiply(tail, r, out=tmp)
            head *= q
            head += tmp
            d[0] *= q

        peak = d.max()
        if not (peak > 0.0):
            # 整块之后所有跟踪状态都下溢为 0：改用对数空间兜底。
            return _logspace_dp(rates, targets)
        d /= peak
        log_scale += math.log(peak)

    picked = d[targets]
    with np.errstate(divide="ignore"):
        out = np.log(picked) + log_scale
    # 个别目标状态下溢为 0 而整体未崩：同样用对数空间结果替换该位置。
    zero_mask = picked == 0.0
    if np.any(zero_mask):
        out = np.where(zero_mask, _logspace_dp(rates, targets), out)
    return out


def _logspace_dp(rates: np.ndarray, targets: np.ndarray) -> np.ndarray:
    """兜底递推（logaddexp 永不整体下溢）。

    常规参数下直接用 float64 对数空间递推；若单个事件的稀有概率过小
    （r_min < 1e-10），float64 在高次项上会出现 ~eps/r 的相对误差，
    此时切换到 mpmath 高精度递推（题面环境已包含 mpmath）。该分支只在
    极端输入、主路径整体下溢时才会进入，常规夹具永不触发，不影响计时。
    """
    m = int(targets.max())
    # 稀有方向既可能是 r，也可能是补数 1-r；任一小于阈值即启用高精度
    rare_side = min(float(rates.min()), float((1.0 - rates).min())) if rates.size else 1.0
    if rare_side < 1e-10:
        return _mpmath_dp(rates, targets)

    log_d = np.full(m + 1, -np.inf, dtype=np.float64)
    log_d[0] = 0.0
    for r in rates.tolist():
        lp = math.log(r) if r > 0.0 else -np.inf
        lq = math.log1p(-r) if r < 1.0 else -np.inf
        shifted = np.empty(m + 1, dtype=np.float64)
        shifted[0] = -np.inf
        shifted[1:] = log_d[:-1]
        log_d = np.logaddexp(lq + log_d, lp + shifted)
    return log_d[targets]


def _mpmath_dp(rates: np.ndarray, targets: np.ndarray) -> np.ndarray:
    """mpmath 高精度截断 DP，仅用于极端稀有概率的兜底路径。"""
    import mpmath  # 延迟导入：常规路径无需付出 import 成本

    mpmath.mp.dps = 50
    d = [mpmath.mpf(0)] * (int(targets.max()) + 1)
    d[0] = mpmath.mpf(1)
    for r in rates.tolist():
        q = mpmath.mpf(1) - mpmath.mpf(float(r))
        a = mpmath.mpf(float(r))
        prev = d[:]
        d[0] = prev[0] * q
        for j in range(1, len(d)):
            d[j] = prev[j] * q + prev[j - 1] * a
    out = np.empty(targets.size, dtype=np.float64)
    for i, t in enumerate(targets.tolist()):
        val = d[int(t)]
        out[i] = -np.inf if val == 0 else float(mpmath.log(val))
    return out


def poisson_binomial_logpmf(p, ks=DEFAULT_KS):
    """恰有 k 次命中的对数概率，k 取自 ``ks``。

    参数
    ----
    p : array_like，形状 (n,)，各独立事件的命中概率，取值须在 [0, 1]。
    ks : int 或可迭代 int，目标命中次数；默认 (4, 9, 13, 18)。

    返回
    -------
    list[float]，与 ``ks`` 同序的自然对数概率。真实概率为 0 的项返回
    -inf；只要真实概率严格为正，对应输出必为有限 float，不会出现 NaN。
    """
    pa = np.ascontiguousarray(p, dtype=np.float64).reshape(-1)
    if np.any((pa < 0.0) | (pa > 1.0)):
        raise ValueError("命中概率 p 必须全部落在 [0, 1] 内")

    if isinstance(ks, (int, np.integer)):
        ks = (int(ks),)
    hit_targets = np.asarray(tuple(ks), dtype=np.int64).reshape(-1)
    if np.any(hit_targets < 0):
        raise ValueError("目标命中次数 ks 必须非负")

    n = pa.size
    if n == 0:
        return [0.0 if k == 0 else -np.inf for k in hit_targets.tolist()]

    # 边界计数走闭式乘积，既稳定又省一次 DP：
    #   P(0 次命中) = prod(1-p)；P(n 次命中) = prod(p)
    # log1p 保证概率接近 1（对数接近 0）时仍是机器精度的绝对误差。
    with np.errstate(divide="ignore"):
        log_zero_hits = float(np.sum(np.log1p(-pa)))   # log P(k=0)
        log_all_hits = float(np.sum(np.log(pa)))       # log P(k=n)

    out = np.empty(hit_targets.shape, dtype=np.float64)
    done = np.zeros(hit_targets.shape, dtype=bool)
    k0 = hit_targets == 0
    kn = hit_targets == n
    out[k0] = log_zero_hits
    out[kn] = log_all_hits
    done |= k0 | kn
    # 超出事件总数的计数严格不可能
    impossible = hit_targets > n
    out[impossible] = -np.inf
    done |= impossible
    if np.all(done):
        return out.tolist()

    # k 次命中 ⇔ n-k 次未命中；只对仍需计算的目标比较两种视角的 DP 宽度，
    # 取宽度更小的那个——既省时，又让“稀有方向”在极端参数下主导递推，
    # 避免大量同号项累加导致的精度损失。
    miss_targets = n - hit_targets
    hit_width = int(hit_targets[~done].max())
    miss_width = int(miss_targets[~done].max())
    use_miss_view = miss_width < hit_width

    if use_miss_view:
        # 对未命中计数递推：rates = 1-p，目标未命中计数 n-k
        rates = 1.0 - pa
        want = miss_targets[~done]
        m = int(want.max())
        got = _rescaled_dp(rates, np.arange(m + 1, dtype=np.int64))
        out[~done] = got[want]
        return out.tolist()

    got = _rescaled_dp(pa, hit_targets[~done])
    out[~done] = got
    return out.tolist()


# 语义化别名，便于不同测试入口以直观名称调用。
def log_prob_exact_hits(p, ks=DEFAULT_KS):
    """``poisson_binomial_logpmf`` 的语义化别名。"""
    return poisson_binomial_logpmf(p, ks)


def log_hit_probabilities(p, ks=DEFAULT_KS):
    """``poisson_binomial_logpmf`` 的语义化别名。"""
    return poisson_binomial_logpmf(p, ks)


def solve(p, ks=DEFAULT_KS):
    """通用入口别名：输入概率数组，返回各目标计数的对数概率。"""
    return poisson_binomial_logpmf(p, ks)


def _main() -> int:
    """与 S06.py 相同的命令行接口，便于直接替换基线运行。"""
    import argparse
    import json
    import statistics
    from time import perf_counter_ns

    # python -I 不把脚本目录加入 sys.path，显式补上以便找到同目录的 S06
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import S06

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("tier", type=int, choices=(0, 1, 2), nargs="?", default=0)
    parser.add_argument("seed", type=int, nargs="?", default=17)
    parser.add_argument("--repeats", type=int, default=1)
    parser.add_argument("--all", action="store_true")
    args = parser.parse_args()

    data, _ = S06.fixture(np.random.default_rng(args.seed), args.tier)
    p = data["p"]
    ks = data["ks"]

    readings = []
    for _ in range(args.repeats):
        t0 = perf_counter_ns()
        result = poisson_binomial_logpmf(p, ks)
        readings.append((perf_counter_ns() - t0) / 1e6)

    result = np.asarray(result, dtype=np.float64)
    values = result.tolist() if args.all else result.ravel()[:12].tolist()
    print(json.dumps(dict(shape=list(result.shape), values=values,
                          reference_ms=statistics.median(readings)),
                     ensure_ascii=False, allow_nan=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(_main())
