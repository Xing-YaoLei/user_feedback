#!/usr/bin/env python
"""Local test entry point for AI-20261211-S24.

Runs the solution against the reference implementation shipped in ``S24.py``
over several seeds and both sample tiers, and reports:

  * bitwise/output agreement of the 73 slot masses with the reference,
  * per-item relative error against the 1e-11 acceptance bound,
  * total-mass agreement (per-item sum),
  * the speed ratio versus the in-process reference, per the task's rule
    "whole batch must take at most one tenth of the same-machine baseline".

Usage:
    <python> run_tests.py [--seeds N] [--repeats N]
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from statistics import median

# The task fixes a single-threaded runtime; pin the numeric-library thread
# pools before NumPy is imported so timings are reproducible.
for _var in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS",
             "VECLIB_MAXIMUM_THREADS", "NUMEXPR_NUM_THREADS"):
    os.environ[_var] = "1"

import numpy as np

import solution
import S24

REL_TOL = 1e-11
SPEED_FACTOR = 10.0     # must be at least this many times faster than baseline


def check_case(lo, hi, weight, bins, ref_values, got):
    """Return a dict describing the comparison of one case."""
    ref = np.asarray(ref_values, dtype=np.float64)
    got = np.asarray(got, dtype=np.float64)
    if got.shape != ref.shape:
        return {"ok": False, "reason": f"shape {got.shape} != {ref.shape}"}
    nz = ref != 0
    bad_zero = int(np.count_nonzero(got[~nz]))
    if nz.any():
        rel = float(np.max(np.abs(got[nz] - ref[nz]) / np.abs(ref[nz])))
    else:
        rel = 0.0
    abs_err = float(np.max(np.abs(got - ref))) if ref.size else 0.0
    # Total mass over all slots must match item by item.
    sum_ref = float(ref.sum())
    sum_got = float(got.sum())
    sum_rel = abs(sum_got - sum_ref) / abs(sum_ref) if sum_ref else abs(sum_got)
    ok = (bad_zero == 0) and (rel <= REL_TOL) and (sum_rel <= REL_TOL)
    return {
        "ok": ok,
        "rel": rel,
        "abs": abs_err,
        "sum_rel": sum_rel,
        "bad_zero": bad_zero,
        "bit_identical": bool(np.array_equal(got, ref)),
    }


def timed(fn, repeats):
    readings = []
    last = None
    for _ in range(repeats):
        start = time.perf_counter_ns()
        last = fn()
        readings.append((time.perf_counter_ns() - start) / 1e6)
    return median(readings), last


def main(argv=None):
    p = argparse.ArgumentParser()
    p.add_argument("--seeds", type=int, default=5)
    p.add_argument("--repeats", type=int, default=9)
    args = p.parse_args(argv)

    failures = []
    worst_rel = 0.0
    speeds = []

    for tier in (0, 1):
        for seed in range(args.seeds):
            data, reference = S24.fixture(np.random.default_rng(seed), tier)
            bins = 73
            ref_vals = reference()

            # Correctness: run the solution.
            got = solution.run(data)
            res = check_case(data["lo"], data["hi"], data["weight"], bins,
                             ref_vals, got)
            worst_rel = max(worst_rel, res["rel"])
            tag = "tier%d/seed%d" % (tier, seed)
            status = "PASS" if res["ok"] else "FAIL"
            if not res["ok"]:
                failures.append(tag)
            print(
                "%-10s %s  rel=%.2e  abs=%.2e  sum_rel=%.2e  zeros_ok=%s  bitid=%s"
                % (tag, status, res["rel"], res["abs"], res["sum_rel"],
                   res["bad_zero"] == 0, res["bit_identical"])
            )

            # Speed: only meaningful for the full-size tier.
            if tier == 1 and seed == 0:
                base_ms, _ = timed(reference, args.repeats)
                ours_ms, _ = timed(lambda: solution.run(data), args.repeats)
                ratio = base_ms / ours_ms
                speeds.append((base_ms, ours_ms, ratio))
                print("  timing: baseline %.3f ms  solution %.3f ms  speedup %.1fx"
                      % (base_ms, ours_ms, ratio))

    print("-" * 72)
    print("worst per-item relative error: %.3e (bound %.0e)" % (worst_rel, REL_TOL))
    print("relative-error headroom: %.1fx" % (REL_TOL / worst_rel if worst_rel else float("inf")))
    if speeds:
        base_ms, ours_ms, ratio = speeds[0]
        verdict = "PASS" if ratio >= SPEED_FACTOR else "FAIL"
        print("speed vs baseline: %s (%.1fx, need >= %.0fx)"
              % (verdict, ratio, SPEED_FACTOR))
        if ratio < SPEED_FACTOR:
            failures.append("speed")
    else:
        print("speed: not measured")

    print("-" * 72)
    if failures:
        print("FAILED:", ", ".join(failures))
        return 1
    print("ALL CHECKS PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
