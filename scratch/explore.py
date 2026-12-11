"""Scratch exploration: stable near-1 beta interval probability.

Math
----
p = P(lo < X < hi), X~Beta(a,b), a,b positive integers, lo,hi near 1.
Set x = 1-t, r = 1-lo, q = (1-hi)/(1-lo) in (0,1). Then limits x in [q r, r]:

p = r^b / B(a,b) * integral_q^1 y^{b-1} (1 - r y)^{a-1} dy
  = r^b * (a+b-1)! / ((a-1)!(b-1)!)
    * sum_{k=0}^{a-1} (-1)^k C(a-1,k) r^k * (1 - q^{b+k})/(b+k).

Everything is positive-ish; for the tier-1 fixture r <= 3e-4 so the
alternating series is monotone and cancellation is negligible.
"""
import json
import sys
import time

import numpy as np
import mpmath as mp
from scipy.special import gammaln

sys.path.insert(0, "/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro291-350-20261212/runs/pro336/round-1/attempt-2/workspace")
from S02 import fixture  # noqa: E402

WS = "/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro291-350-20261212/runs/pro336/round-1/attempt-2/workspace"


def solve_np(a, b, lo, hi):
    a = np.asarray(a, dtype=np.int64)
    b = np.asarray(b, dtype=np.int64)
    lo = np.asarray(lo, dtype=np.float64)
    hi = np.asarray(hi, dtype=np.float64)
    r = 1.0 - lo
    q = (1.0 - hi) / r
    n = a - 1
    amax = int(a.max())
    k = np.arange(amax, dtype=np.float64)[None, :]          # (1, K)
    ki = np.arange(amax, dtype=np.int64)                    # (K,)
    # binomial coefficients C(a-1, k) for each row via recurrence over k
    # coeff[j, k] = C(n_j, k), zero for k > n_j
    coeff = np.zeros((a.shape[0], amax), dtype=np.float64)
    coeff[:, 0] = 1.0
    for kk in range(1, amax):
        # C(n,k) = C(n,k-1) * (n-k+1)/k
        coeff[:, kk] = coeff[:, kk - 1] * (n.astype(np.float64) - kk + 1.0) / kk
    valid = ki[None, :] <= n[:, None]
    signs = np.where(ki[None, :] % 2 == 0, 1.0, -1.0)
    # term factor: (-1)^k C(n,k) r^k (1 - q^(b+k))/(b+k)
    rk = np.power(r[:, None], ki[None, :].astype(np.float64))
    qpow = np.power(q[:, None], (b[:, None] + ki[None, :]).astype(np.float64))
    integ = (1.0 - qpow) / (b[:, None] + ki[None, :].astype(np.float64))
    terms = signs * coeff * rk * integ
    terms = np.where(valid, terms, 0.0)
    S = terms.sum(axis=1)
    # r^b / B(a,b) = r^b * (a+b-1)! / ((a-1)!(b-1)!)
    log_pref = b * np.log(r) + gammaln(a + b) - gammaln(a) - gammaln(b)
    pref = np.exp(log_pref)
    return pref * S


def solve_scalar(a, b, lo, hi):
    import math
    out = []
    for ai, bi, loi, hii in zip(a, b, lo, hi):
        r = 1.0 - loi
        q = (1.0 - hii) / r
        n = int(ai) - 1
        S = 0.0
        c = 1.0  # C(n,0)
        rk = 1.0
        for k in range(n + 1):
            if k > 0:
                c = c * (n - k + 1) / k
                rk *= r
            qbk = math.pow(q, bi + k)
            integ = (1.0 - qbk) / (bi + k)
            term = c * rk * integ
            if k & 1:
                S -= term
            else:
                S += term
        pref = math.exp(bi * math.log(r) + math.lgamma(ai + bi) - math.lgamma(ai) - math.lgamma(bi))
        out.append(pref * S)
    return out


def main():
    saved = json.load(open(f"{WS}/scratch/tier1_ref.json"))["values"]
    rng = np.random.default_rng(17)
    data, ref = fixture(rng, 1)
    a, b, lo, hi = data["a"], data["b"], data["lo"], data["hi"]

    got_np = solve_np(a, b, lo, hi)
    got_sc = np.asarray(solve_scalar(a, b, lo, hi), dtype=np.float64)
    refv = np.asarray(saved, dtype=np.float64)

    for name, got in (("np", got_np), ("scalar", got_sc)):
        rel = np.abs(got - refv) / np.maximum(np.abs(refv), np.finfo(np.float64).tiny)
        worst = rel.max()
        i = int(rel.argmax())
        print(f"[{name}] worst rel err vs saved mpmath85: {worst:.3e} at idx {i}")
        print(f"   ref={refv[i]!r} got={got[i]!r}")
        nfail = int((rel > 2e-10).sum())
        print(f"   items >2e-10: {nfail}")

    # independent high precision check via mpmath series at 110 dps
    with mp.workdps(110):
        worst_mp = 0.0
        for i in range(96):
            ai, bi = int(a[i]), int(b[i])
            ri = 1.0 - float(lo[i])
            qi = (1.0 - float(hi[i])) / ri
            S = mp.mpf("0")
            n = ai - 1
            for k in range(n + 1):
                ck = mp.binomial(n, k)
                S += ((-1) ** k) * ck * (mp.mpf(ri) ** k) * (1 - mp.power(qi, bi + k)) / (bi + k)
            pref = mp.power(mp.mpf(ri), bi) / mp.beta(ai, bi)
            p = pref * S
            g = mp.mpf(repr(float(got_np[i])))
            err = abs(g - p) / abs(p)
            if err > worst_mp:
                worst_mp = err
                wi = i
        print(f"[mp-series 110dps] worst rel err of np solver: {float(worst_mp):.3e} at idx {wi}")

    # tier 0 sample vs question preview
    preview = [
        0.001432628726730923, 0.07948685256380388, 0.012415519554904855,
        0.0006883403742678154, 0.039395643338279766, 0.015414629163532497,
        0.026835792682363403, 0.006404628933769222, 0.001022855340156091,
        0.011931714365128014, 0.015417490795491776, 0.010851239001910653,
    ]
    rng0 = np.random.default_rng(17)
    d0, ref0 = fixture(rng0, 0)
    g0 = solve_np(d0["a"], d0["b"], d0["lo"], d0["hi"])
    rel0 = np.abs(g0 - np.asarray(preview)) / np.asarray(preview)
    print("[tier0 vs preview] worst rel:", rel0.max())
    print("got:", repr(g0.tolist()))

    # timing
    def bench(fn, repeats=51):
        fn()  # warm
        ts = []
        for _ in range(repeats):
            t0 = time.perf_counter_ns()
            fn()
            ts.append((time.perf_counter_ns() - t0) / 1e6)
        return float(np.median(ts)), min(ts)

    t_np, mn_np = bench(lambda: solve_np(a, b, lo, hi).tolist())
    t_sc, mn_sc = bench(lambda: solve_scalar(a, b, lo, hi))
    t_ref, mn_ref = bench(ref, repeats=21)
    print(f"timing ms median/min: np={t_np:.4f}/{mn_np:.4f}  scalar={t_sc:.4f}/{mn_sc:.4f}  mpmathRef={t_ref:.4f}/{mn_ref:.4f}")
    print(f"speedup np vs ref: {t_ref/t_np:.1f}x ; scalar: {t_ref/t_sc:.1f}x")
    print(f"threshold ref/30 = {t_ref/30:.4f} ms")


if __name__ == "__main__":
    main()
