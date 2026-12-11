"""Local test entry point for AI-20261211-B16.

Runs with the pinned interpreter:
  /Users/.../runtime/bin/python run_tests.py

Checks
------
1. Exactness: bit-identical output vs the per-pair reference in ``B16.py``
   for the shipped fixtures (tiers 0/1, several seeds) and for adversarial
   fuzz cases (flipped endpoints, touching edges, out-of-range, degenerate).
2. Speed: median-of-repeats wall time of this solver vs the baseline
   reference on the same tier-1 workload, single-threaded, input already
   resident in memory, timing including prep and result assembly.
   Requirement: solver <= reference / 10.
"""

import json
import statistics
import sys
import time

import numpy as np
import torch

torch.set_num_threads(1)

import B16
import solution


def ref_call(box, image):
    """The reference implementation from B16.py, taking arrays directly."""
    out = []
    for (a, b), rows in zip(image.tolist(), box.tolist()):
        result = []
        for A, B in rows:
            def clip(r):
                return (max(0, r[0]), max(0, r[1]), min(a, r[2]), min(b, r[3]))

            def area(x):
                return max(0, x[2] - x[0]) * max(0, x[3] - x[1])

            A = clip(A)
            B = clip(B)
            common = area([max(A[0], B[0]), max(A[1], B[1]), min(A[2], B[2]), min(A[3], B[3])])
            result.append([area(A) + area(B) - common, common])
        out.append(result)
    return torch.tensor(out)


def exactness():
    failures = []
    cases = 0

    # --- shipped fixtures -------------------------------------------------
    for seed in (17, 0, 1, 2, 99):
        for tier in (0, 1):
            inputs, _ = B16.fixture(seed, tier)
            box, image = inputs["box"], inputs["image"]
            got = solution.compute(box, image)
            want = ref_call(box, image)
            cases += 1
            if got.shape != want.shape or got.dtype != want.dtype or not torch.equal(got, want):
                failures.append(f"fixture seed={seed} tier={tier}")

    # --- adversarial fuzz ------------------------------------------------
    g = torch.Generator().manual_seed(20261211)
    for trial in range(60):
        n = int(torch.randint(1, 9, (1,), generator=g))
        p = int(torch.randint(1, 40, (1,), generator=g))
        if trial % 3 == 0:
            # heavy on flips / touching / out-of-range: tight coordinate range
            box = torch.randint(-3, 5, (n, p, 2, 4), generator=g)
        elif trial % 3 == 1:
            # mixed extremes
            box = torch.randint(-100, 120, (n, p, 2, 4), generator=g)
        else:
            box = torch.randint(-40, 61, (n, p, 2, 4), generator=g)
        image = torch.randint(1, 41, (n, 2), generator=g)
        got = solution.compute(box, image)
        want = ref_call(box, image)
        cases += 1
        if got.shape != want.shape or got.dtype != want.dtype or not torch.equal(got, want):
            bad = (got != want).nonzero()
            failures.append(f"fuzz trial={trial} first_bad={bad[:1].tolist()}")

    # --- explicit edge cases ---------------------------------------------
    hand_box = torch.tensor([
        [[[0, 0, 4, 4], [4, 0, 8, 4]]],       # touching edges -> common 0
        [[[5, 5, 1, 1], [0, 0, 3, 3]]],       # flipped first -> empty
        [[[-9, -9, -3, -3], [2, 2, 30, 30]]],  # fully outside -> empty
        [[[-5, -5, 50, 50], [-5, -5, 50, 50]]],  # identical, over-range
        [[[0, 0, 0, 0], [0, 0, 0, 0]]],       # degenerate zero-size
        [[[3, 3, 3, 9], [3, 3, 3, 9]]],       # zero width
    ], dtype=torch.int64)
    hand_img = torch.tensor([[6, 6], [6, 6], [6, 6], [4, 4], [6, 6], [6, 6]], dtype=torch.int64)
    got = solution.compute(hand_box, hand_img)
    want = ref_call(hand_box, hand_img)
    cases += 1
    if not torch.equal(got, want):
        failures.append(f"hand first_bad={(got != want).nonzero()[:1].tolist()}")

    # --- huge coordinates (beyond int64 square) ---------------------------
    BIG = 3_000_000_000
    big_box = torch.tensor([
        [[[-BIG, -BIG, BIG, BIG], [0, 0, BIG, BIG]]],
        [[[BIG, BIG, -BIG, -BIG], [1, 1, 2, 2]]],
    ], dtype=torch.int64)
    big_img = torch.tensor([[BIG, BIG], [BIG, BIG]], dtype=torch.int64)
    got = solution.compute(big_box, big_img)
    want = ref_call(big_box, big_img)
    cases += 1
    if not torch.equal(got, want):
        failures.append(f"bigint got={got.tolist()} want={want.tolist()}")

    return cases, failures


def timing(repeats=9):
    inputs, _ = B16.fixture(17, 1)
    box, image = inputs["box"], inputs["image"]
    want = ref_call(box, image)

    # reference timing: 3 passes (177 ms each is costly, median of 3 is enough)
    ref_times = []
    for _ in range(3):
        t0 = time.perf_counter_ns()
        r = ref_call(box, image)
        ref_times.append((time.perf_counter_ns() - t0) / 1e6)
    assert torch.equal(r, want)

    sol_times = []
    for _ in range(repeats):
        t0 = time.perf_counter_ns()
        out = solution.compute(box, image)
        sol_times.append((time.perf_counter_ns() - t0) / 1e6)

    ok = torch.equal(out, want)
    ref_med = statistics.median(ref_times)
    sol_med = statistics.median(sol_times)
    return ref_med, sol_med, ok, min(sol_times), max(sol_times)


def main():
    cases, failures = exactness()
    print(f"exactness: {cases} cases, {len(failures)} failures")
    for f in failures:
        print("  FAIL", f)

    ref_med, sol_med, ok, lo, hi = timing()
    ratio = sol_med / ref_med
    print(f"timing tier1: reference median {ref_med:.3f} ms | "
          f"solver median {sol_med:.3f} ms (min {lo:.3f}, max {hi:.3f}) | "
          f"speedup {ref_med / sol_med:.1f}x | ratio {ratio:.4f}")
    print(f"timing exact match: {ok}")

    ok_all = not failures and ok and ratio <= 0.1
    print(json.dumps({"pass": ok_all, "cases": cases, "failures": len(failures),
                      "speedup": ref_med / sol_med, "ratio": ratio}, ensure_ascii=False))
    return 0 if ok_all else 1


if __name__ == "__main__":
    sys.exit(main())
