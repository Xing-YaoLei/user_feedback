"""Local test entry point for AI-20261211-S22.

Run with the pinned interpreter:
    /Users/.../runtime/bin/python -I run_tests.py

Checks, on the same use case / build / single-thread conditions as the task:
  * exact reproduction of the provided sample (tier 0, seed 17);
  * exact agreement with the O(n*8) reference on the 2^17 tier;
  * translation invariance: adding one large integer to every point keeps the
    eight energies identical, with per-element ratio error <= 1e-12;
  * single-thread median total time (input resident in memory, including
    preparation and result assembly) below 1/15 of the shipped baseline.
"""

from __future__ import annotations

import json
import os
import platform
import sys
from statistics import median
from time import perf_counter_ns

# Single-threaded execution is fixed by the task; pin the BLAS/OpenMP pools
# before NumPy is imported anywhere downstream.
for _v in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS",
           "NUMEXPR_NUM_THREADS", "VECLIB_MAXIMUM_THREADS"):
    os.environ.setdefault(_v, "1")

import numpy as np  # noqa: E402

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import solution  # noqa: E402

SCALES = (2, 4, 8, 16, 32, 64, 128, 256)
SAMPLE = [119218.5, 67603.25, 19271.375, 13582.0625, 4768.71875,
          4664.203125, 416.8515625, 4.78515625]
SPEEDUP = 15.0
TOL = 1e-12


def make_fixture(seed=17, tier=0):
    n = 256 if not tier else 1 << 17
    x = np.random.default_rng(seed).integers(-55, 55, n, dtype=np.int64)
    if tier:
        x += 2 ** 49
    return x


def reference_energies(x):
    """Direct per-scale reference exactly as shipped in S22.py."""
    a = x - x[0]
    return [sum(((int(np.sum(row[:s // 2], dtype=np.int64))
                  - int(np.sum(row[s // 2:], dtype=np.int64))) ** 2
                 for row in a.reshape(-1, s))) / s for s in SCALES]


def ratio_error(got, want):
    return max((abs(g - w) / abs(w) if w else abs(g))
               for g, w in zip(got, want))


def timed_median(fn, repeats):
    ts = []
    out = None
    for _ in range(repeats):
        start = perf_counter_ns()
        out = fn()
        ts.append((perf_counter_ns() - start) / 1e6)
    return out, median(ts)


def main():
    checks = []

    def check(name, ok, detail=""):
        checks.append((name, bool(ok), detail))
        print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  — {detail}" if detail else ""))

    # 1. Sample reproduction (tier 0, seed 17), exact.
    x0 = make_fixture(17, 0)
    got0 = solution.haar_detail_energies(x0)
    check("sample tier0 equals provided sample values exactly",
          got0 == SAMPLE, f"got={got0}")

    # 2. Exact agreement with the reference on the timed tier.
    x1 = make_fixture(17, 1)
    got1 = solution.haar_detail_energies(x1)
    want1 = reference_energies(x1)
    check("tier1 (n=2^17) matches reference exactly", got1 == want1,
          f"max_rel={ratio_error(got1, want1):.3e}")

    # 3. Translation invariance under one large common integer.
    for offset in (2 ** 49, 10 ** 12, 2 ** 62):
        shifted = x1 + np.int64(offset) if offset < 2 ** 63 else x1
        if offset >= 2 ** 62:
            shifted = (x1.astype(object) + offset).tolist()  # beyond int64
        got_s = solution.haar_detail_energies(shifted)
        err = ratio_error(got_s, got1)
        check(f"translation invariance (offset={offset}) ratio error <= 1e-12",
              err <= TOL, f"ratio_error={err:.3e}")

    # 4. Embedded instruction-style check: fixture plus one big integer, the
    #    ratio error against the unshifted run must stay under 1e-12.
    for off in (2 ** 49, -7 * 10 ** 11, 12345678901):
        a = solution.haar_detail_energies(x1)
        b = solution.haar_detail_energies((x1.astype(np.int64) + np.int64(off)))
        check(f"consistency vs offset {off}", ratio_error(b, a) <= TOL,
              f"ratio_error={ratio_error(b, a):.3e}")

    # 5. Block-coverage edge cases: odd / small / non-power-of-two lengths.
    #    Only complete, non-overlapping blocks count -> floor(n/s) blocks; any
    #    trailing partial block is excluded.
    def floor_ref(v, s):
        a = v - v[0]
        nb = a.size // s
        if nb == 0:
            return 0.0
        body = a[:nb * s].reshape(nb, s)
        diff = (np.sum(body[:, : s // 2], axis=1, dtype=np.int64)
                - np.sum(body[:, s // 2:], axis=1, dtype=np.int64))
        return int(np.dot(diff, diff)) / s

    for n in (2, 3, 5, 6, 7, 258, 300, 1000):
        rng = np.random.default_rng(n)
        v = rng.integers(-55, 55, n, dtype=np.int64)
        got = solution.haar_detail_energies(v)
        want = [floor_ref(v, s) for s in SCALES]
        check(f"partial-block lengths n={n}", got == want, f"got={got}")

    # 6. Performance vs shipped baseline (single thread, input in memory).
    base_ref = [sum(((int(np.sum(row[:s // 2], dtype=np.int64))
                      - int(np.sum(row[s // 2:], dtype=np.int64))) ** 2
                     for row in (x1 - x1[0]).reshape(-1, s))) / s for s in SCALES]
    base_fn = lambda: [sum(((int(np.sum(row[:s // 2], dtype=np.int64))
                            - int(np.sum(row[s // 2:], dtype=np.int64))) ** 2
                           for row in (x1 - x1[0]).reshape(-1, s))) / s for s in SCALES]
    _, base_ms = timed_median(base_fn, repeats=7)
    _, sol_ms = timed_median(lambda: solution.haar_detail_energies(x1), repeats=51)
    speedup = base_ms / sol_ms if sol_ms else float("inf")
    check(f"single-thread total time < baseline/15",
          speedup > SPEEDUP,
          f"baseline={base_ms:.4f} ms, solution={sol_ms:.5f} ms, x{speedup:.1f}")

    # 7. Result assembly sanity: exactly 8 finite non-negative entries.
    ok = (len(got1) == 8 and all(np.isfinite(got1)) and all(g >= 0 for g in got1))
    check("eight finite non-negative energies", ok, f"values={got1}")

    print("\nenvironment:",
          json.dumps(dict(python=sys.version.split()[0],
                          numpy=np.__version__,
                          platform=platform.platform(),
                          machine=platform.machine(),
                          threads={k: os.environ.get(k) for k in
                                   ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS",
                                    "MKL_NUM_THREADS", "VECLIB_MAXIMUM_THREADS")})))

    failed = [n for n, ok, _ in checks if not ok]
    print(f"\n{len(checks) - len(failed)}/{len(checks)} checks passed")
    if failed:
        print("FAILED:", failed)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
