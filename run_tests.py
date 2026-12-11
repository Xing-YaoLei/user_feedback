"""Local test entry for AI-20261211-B28.

Run with the task's interpreter, e.g.:

    /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro291-350-20261212/runtime/bin/python run_tests.py

Checks
  1. constraint validity: non-negative, only valid classes non-zero,
     sum == requested total (abs err <= 1e-8),
  2. agreement with the provided B28 reference generator: per-entry
     absolute and relative error <= 1e-8,
  3. the shipped sample (tier 0, seed 17) against question.json's preview,
  4. deep-fallback correctness (rows needing > _TOP_K sorted terms),
  5. wall-clock median vs the in-memory reference on the full 505x183 fixture:
     solution time <= reference time / 4 (all single-threaded).
"""

import json
import os
import sys
from statistics import median
from time import perf_counter_ns

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import numpy as np  # noqa: E402
import torch  # noqa: E402

import B28  # noqa: E402
import solution  # noqa: E402

torch.set_num_threads(1)

ABS_TOL = 1e-8
REL_TOL = 1e-8
TIME_RATIO = 0.25

failures = []


def report(ok, label, detail=""):
    status = "PASS" if ok else "FAIL"
    print(f"[{status}] {label}" + (f"  {detail}" if detail else ""))
    if not ok:
        failures.append(label)


def to_numpy(a):
    return a.detach().cpu().numpy() if isinstance(a, torch.Tensor) else np.asarray(a)


def errors(out, ref):
    out = to_numpy(out).astype(np.float64)
    ref = to_numpy(ref).astype(np.float64)
    abs_err = np.abs(out - ref)
    denom = np.maximum(np.abs(ref), np.finfo(np.float64).tiny)
    rel_ok = np.where(ref == 0.0, abs_err <= ABS_TOL, abs_err / denom <= REL_TOL)
    return float(abs_err.max()) if abs_err.size else 0.0, bool(
        (abs_err <= ABS_TOL).all() and rel_ok.all())


def check_fixture(seed, tier):
    inputs, reference = B28.fixture(seed, tier)
    ref = reference()
    out = solution.solve(inputs["x"], inputs["valid"], inputs["total"])
    out = to_numpy(out)

    valid = to_numpy(inputs["valid"]).astype(bool)
    total = to_numpy(inputs["total"]).reshape(-1)

    max_abs, close = errors(out, ref)
    nonneg = bool((out >= 0.0).all())
    zeros = bool((out[~valid] == 0.0).all())
    sums = np.where(valid, out, 0.0).sum(axis=1)
    sum_err = float(np.abs(sums - total).max()) if out.size else 0.0

    ok = close and nonneg and zeros and sum_err <= ABS_TOL
    report(
        ok,
        f"fixture tier={tier} seed={seed}",
        f"max_abs={max_abs:.2e} sum_err={sum_err:.2e} "
        f"nonneg={nonneg} invalid_zero={zeros}",
    )
    return inputs, reference


def check_sample():
    with open(os.path.join(HERE, "question.json"), encoding="utf-8") as fh:
        q = json.load(fh)
    preview = np.asarray(q["随题样例"]["结果预览"], dtype=np.float64)
    inputs, _ = B28.fixture(17, 0)
    out = to_numpy(solution.solve(inputs["x"], inputs["valid"], inputs["total"]))
    flat = out.ravel()
    n = len(preview)
    got = flat[:n]
    ok = bool(np.allclose(got, preview, rtol=REL_TOL, atol=ABS_TOL)) and \
        out.size == int(q["随题样例"]["结果项数"])
    report(ok, "sample tier=0 seed=17 preview",
           f"shape={list(out.shape)} first={got[:3].tolist()}")


def check_deep_path():
    rng = np.random.default_rng(7)
    n, w = 32, 183
    x = np.sort(rng.random((n, w)), axis=1)[:, ::-1] * 100.0
    valid = np.zeros((n, w), dtype=bool)
    valid[:, :100] = True
    total = np.full((n, 1), 4000.0)  # needs ~40 sorted terms (k > _TOP_K)
    out = solution.solve(x, valid, total)
    # rebuild reference logic on these arrays
    r = np.zeros_like(x)
    for i in range(n):
        a = torch.from_numpy(x[i, valid[i]])
        o = a.sort(descending=True).values
        c = torch.arange(1, len(a) + 1, dtype=torch.double)
        t = (o.cumsum(0) - float(total[i, 0])) / c
        k = int((o > t).sum())
        r[i, valid[i]] = (a - t[k - 1]).clamp_min(0).numpy()
    max_abs, close = errors(out, r)
    sums = np.where(valid, to_numpy(out), 0.0).sum(axis=1)
    sum_err = float(np.abs(sums - total.ravel()).max())
    report(close and sum_err <= ABS_TOL, "deep fallback (k > _TOP_K)",
           f"max_abs={max_abs:.2e} sum_err={sum_err:.2e}")


def check_timing(seed=17):
    inputs, reference = B28.fixture(seed, 1)
    x, valid, total = inputs["x"], inputs["valid"], inputs["total"]

    def timed(fn, reps=15):
        fn()
        ts = []
        for _ in range(reps):
            s = perf_counter_ns()
            fn()
            ts.append((perf_counter_ns() - s) / 1e6)
        return median(ts)

    ref_ms = timed(reference)
    sol_ms = timed(lambda: solution.solve(x, valid, total))
    ratio = sol_ms / ref_ms
    report(
        ratio <= TIME_RATIO,
        f"timing tier=1 seed={seed}",
        f"ref={ref_ms:.3f}ms sol={sol_ms:.3f}ms ratio={ratio:.4f} (need <= {TIME_RATIO})",
    )


def main():
    check_fixture(17, 0)
    for seed in (1, 2, 17, 42):
        check_fixture(seed, 1)
    check_sample()
    check_deep_path()
    check_timing(17)

    if failures:
        print(f"\n{len(failures)} check(s) FAILED: {failures}")
        return 1
    print("\nAll checks passed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
