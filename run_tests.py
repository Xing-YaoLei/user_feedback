"""Local acceptance runner for AI-20261211-S26.

Usage (with the pinned interpreter, single thread):

    /Users/.../runtime/bin/python -I run_tests.py            # full check
    /Users/.../runtime/bin/python -I run_tests.py --quick    # fewer seeds

Checks performed
----------------
1. Sample reproduction: tier 0, seed 17 must reproduce every value listed in
   ``question.json`` (relative error <= 1e-9; in practice bit-identical).
2. Accuracy sweep: tier 1 over many seeds, relative error <= 1e-9 against the
   bundled reference, plus an mpmath cross-check that the reference itself is
   accurate to ~1e-15 so the tolerance is meaningful.
3. Edge cases: exact tie groups, a fraction that lands exactly on a group
   boundary, zero weights, a single distinct value, and tiny budgets.
4. Timing: median wall time of the full 2048-query call, compared to the
   bundled reference on the same machine and inputs already resident in
   memory.  Acceptance requires speed-up > 20x.
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from statistics import median
from time import perf_counter_ns

# Pin single-threaded execution before NumPy is imported.
for _v in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS",
           "VECLIB_MAXIMUM_THREADS", "NUMEXPR_NUM_THREADS"):
    os.environ[_v] = "1"

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from S26 import fixture                     # noqa: E402
from solution import tail_averages          # noqa: E402

TOL = 1e-9
SPEEDUP_REQUIRED = 20.0


def rel_err(got, want):
    got = np.asarray(got, dtype=np.float64)
    want = np.asarray(want, dtype=np.float64)
    if got.shape != want.shape:
        raise AssertionError(f"shape mismatch: {got.shape} vs {want.shape}")
    if not np.all(np.isfinite(got)):
        raise AssertionError("non-finite values in result")
    denom = np.where(want != 0.0, np.abs(want), np.inf)
    with np.errstate(invalid="ignore", divide="ignore"):
        rel = np.abs(got - want) / denom
    # Zero reference values must be matched exactly (absolute fallback).
    zero_mask = want == 0.0
    if np.any(zero_mask):
        bad = np.abs(got[zero_mask]) > 0.0
        if np.any(bad):
            raise AssertionError(f"non-zero result where reference is 0: {got[zero_mask][bad]}")
    return float(np.max(rel)) if rel.size else 0.0


def check_sample():
    data, ref = fixture(np.random.default_rng(17), 0)
    got = tail_averages(data["x"], data["w"], data["fractions"])
    want = np.asarray(ref(), dtype=np.float64)
    sample = json.loads((HERE / "question.json").read_text(encoding="utf-8"))
    preview = np.asarray(sample["随题样例"]["结果预览"], dtype=np.float64)
    assert got.shape == (sample["随题样例"]["结果项数"],), got.shape
    e_ref = rel_err(got, want)
    e_preview = rel_err(got, preview)
    assert e_ref <= TOL, f"sample vs reference rel err {e_ref:.3e}"
    assert e_preview <= TOL, f"sample vs published preview rel err {e_preview:.3e}"
    exact = bool(np.array_equal(got, preview))
    print(f"[sample]  shape={got.shape}  rel(ref)={e_ref:.3e}  "
          f"rel(preview)={e_preview:.3e}  bit-identical={exact}")
    return got, preview


def check_accuracy(seeds):
    worst = (0.0, None)
    for seed in seeds:
        data, ref = fixture(np.random.default_rng(seed), 1)
        got = tail_averages(data["x"], data["w"], data["fractions"])
        want = np.asarray(ref(), dtype=np.float64)
        e = rel_err(got, want)
        if e > worst[0]:
            worst = (e, seed)
        assert e <= TOL, f"seed {seed}: rel err {e:.3e} > {TOL:.0e}"
    print(f"[accuracy] {len(seeds)} tier-1 seeds  worst rel err {worst[0]:.3e} "
          f"(seed {worst[1]})  tol {TOL:.0e}")
    return worst


def check_high_precision(seeds=(17, 91, 5)):
    """Confirm the reference itself is near-exact, so TOL is meaningful."""
    import mpmath as mp
    mp.mp.dps = 60
    worst_ref = 0.0
    worst_ours = 0.0
    for seed in seeds:
        data, ref = fixture(np.random.default_rng(seed), 1)
        x = data["x"]; w = data["w"]; fr = data["fractions"]
        want = np.asarray(ref(), dtype=np.float64)
        got = tail_averages(x, w, fr)
        order = np.argsort(-x, kind="stable")
        a = [int(v) for v in x[order]]
        b = [int(v) for v in w[order]]
        cw = [0]; cv = [0]
        for ai, bi in zip(a, b):
            cw.append(cw[-1] + bi); cv.append(cv[-1] + ai * bi)
        total = cw[-1]
        idx = np.linspace(0, len(fr) - 1, 48).astype(int)
        for i in idx:
            f = fr[i]
            budget = mp.mpf(float(f)) * total
            lo, hi = 0, len(b)
            while lo < hi:
                mid = (lo + hi + 1) // 2
                if mp.mpf(cw[mid]) <= budget:
                    lo = mid
                else:
                    hi = mid - 1
            j = lo
            num = mp.mpf(cv[j]) if j >= len(b) else mp.mpf(cv[j]) + mp.mpf(a[j]) * (budget - mp.mpf(cw[j]))
            truth = float(num / budget) if budget != 0 else 0.0
            d = abs(truth)
            worst_ref = max(worst_ref, abs(want[i] - truth) / d if d else 0.0)
            worst_ours = max(worst_ours, abs(got[i] - truth) / d if d else 0.0)
    print(f"[precision] mpmath vs reference {worst_ref:.3e} / vs ours {worst_ours:.3e}")
    assert worst_ref <= 1e-13 and worst_ours <= 1e-13


def check_edges():
    # Fraction landing exactly on a group boundary: take the first group whole.
    x = np.array([5, 3, 1], dtype=np.int64)
    w = np.array([2, 3, 5], dtype=np.int64)
    out = tail_averages(x, w, [0.2, 0.5, 1.0, 0.20000000000000004])
    assert out.shape == (4,)
    assert abs(out[0] - 5.0) < 1e-15           # exactly the first group
    assert abs(out[1] - (5 * 2 + 3 * 3) / 5.0) < 1e-12
    assert abs(out[2] - (5 * 2 + 3 * 3 + 1 * 5) / 10.0) < 1e-12

    # Partial split occurs inside a tie group: value must be the group's loss.
    x2 = np.array([4, 4, 4, 4], dtype=np.int64)
    w2 = np.array([1, 1, 1, 1], dtype=np.int64)
    out2 = tail_averages(x2, w2, [0.25, 0.5, 0.75, 0.9])
    assert np.allclose(out2, 4.0, rtol=0, atol=1e-15)

    # Zero-weight samples.
    x3 = np.array([9, 8, 7], dtype=np.int64)
    w3 = np.array([0, 5, 5], dtype=np.int64)
    out3 = tail_averages(x3, w3, [0.5, 1.0])
    assert abs(out3[0] - 8.0) < 1e-12 and abs(out3[1] - 7.5) < 1e-12

    # Tiny fraction: partial mass of the single top item.
    out4 = tail_averages(np.array([-3], dtype=np.int64), np.array([7], dtype=np.int64), [0.01])
    assert abs(out4[0] + 3.0) < 1e-12

    # Empty request list and unsorted input.
    assert tail_averages(x, w, []).shape == (0,)
    out5 = tail_averages(np.array([1, 9, 5]), np.array([1, 1, 1]), [0.34, 0.66])
    out5b = tail_averages(np.array([9, 5, 1]), np.array([1, 1, 1]), [0.34, 0.66])
    assert np.allclose(out5, out5b, rtol=1e-15, atol=0)

    # Zero total weight: no mass, defined as zeros.
    out6 = tail_averages(np.array([1, 2]), np.array([0, 0]), [0.3, 1.0])
    assert np.all(out6 == 0.0)

    print("[edges]   boundary/tie/zero-weight/empty/tiny-budget/unsorted OK")


def timeit(func, repeats):
    ts = []
    for _ in range(repeats):
        t0 = perf_counter_ns()
        out = func()
        ts.append((perf_counter_ns() - t0) / 1e6)
    return out, median(ts), ts


def check_timing(repeats=15, seeds=(17, 1, 2)):
    data, ref = fixture(np.random.default_rng(seeds[0]), 1)
    x, w, fr = data["x"], data["w"], data["fractions"]
    # Inputs resident in memory; time only the call. Warm up once.
    tail_averages(x, w, fr)
    ours, ours_med, _ = timeit(lambda: tail_averages(x, w, fr), repeats)
    want = np.asarray(ref(), dtype=np.float64)
    # Reference is slow; fewer repeats.
    ref_reps = max(3, repeats // 3)
    _, ref_med, _ = timeit(ref, ref_reps)
    e = rel_err(ours, want)
    speedup = ref_med / ours_med
    print(f"[timing]  ours {ours_med:.4f} ms (n={repeats})  reference {ref_med:.2f} ms "
          f"(n={ref_reps})  speed-up {speedup:.1f}x  required >{SPEEDUP_REQUIRED:.0f}x  rel err {e:.2e}")
    assert speedup > SPEEDUP_REQUIRED, f"speed-up {speedup:.1f}x below {SPEEDUP_REQUIRED}x"
    for s in seeds[1:]:
        d, r = fixture(np.random.default_rng(s), 1)
        o = tail_averages(d["x"], d["w"], d["fractions"])
        assert rel_err(o, r()) <= TOL, f"timing seed {s} inaccurate"
    return speedup


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    quick = "--quick" in argv
    seeds = list(range(1, 21)) if quick else list(range(1, 101))
    print(f"numpy {np.__version__}  python {sys.version.split()[0]}  "
          f"threads=1  seeds={len(seeds)}")
    check_sample()
    check_accuracy(seeds)
    check_high_precision()
    check_edges()
    speedup = check_timing(repeats=9 if quick else 15)
    print(json.dumps({"ok": True, "speedup": speedup}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
