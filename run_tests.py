"""Local test entry for AI-056 (run with the pinned Python 3.11 interpreter).

Checks, in order:
  1. the six published sample cases (exact ordered id lists),
  2. arrival-order invariance on shuffled / reversed inputs,
  3. exact agreement with the high-precision reference over many seeds,
  4. extra Python working memory (tracemalloc, started after the input is
     built and before the computation) stays within 8192 bytes,
  5. throughput vs the high-precision reference (median of 5 calls each,
     at least 3x faster on seeds 13, 61 and 97 with A = B = 1).
"""

import gc
import json
import math
import os
import random
import sys
import time
import tracemalloc

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import fixture
import solution

MEM_BUDGET = 8192
SAMPLES = [
    ([0, 0, 13], [132, 195, 230, 251, 279, 293, 384, 447, 475, 545, 601]),
    ([1, 0, 13], [132, 195, 230, 251, 279, 293, 384, 447, 475, 545, 601]),
    ([0, 1, 13], [132, 195, 230, 251, 279, 293, 384, 447, 475, 545, 601]),
    ([1, 1, 13], [132, 195, 230, 251, 279, 293, 384, 447, 475, 545, 601]),
    ([1, 1, 61], [55, 69, 160, 244, 300, 342, 475, 482, 496, 629, 643]),
    ([1, 1, 97], [41, 55, 153, 363, 370, 398, 552, 594, 720, 755, 5]),
]

failures = []


def check(name, ok, detail=""):
    print(("PASS " if ok else "FAIL ") + name + ((" :: " + detail) if detail else ""))
    if not ok:
        failures.append(name)


def sample_cases():
    for params, expected in SAMPLES:
        rows = fixture.observations(*params)
        got = solution.replay(rows)
        check("sample %s" % (params,), got == expected, "got=%r" % (got,))


def order_invariance():
    for params, _ in SAMPLES:
        rows = fixture.observations(*params)
        base = solution.replay(rows)
        for trial in range(4):
            shuffled = list(rows)
            random.Random(1000 + trial).shuffle(shuffled)
            got = solution.replay(shuffled)
            check("shuffle %s trial %d" % (params, trial), got == base,
                  "got=%r base=%r" % (got, base))
        check("reversed %s" % (params,), solution.replay(rows[::-1]) == base)


def correctness_vs_reference():
    bad = 0
    for seed in range(0, 120):
        for a in (0, 1):
            for b in (0, 1):
                rows = fixture.observations(a, b, seed)
                if solution.replay(rows) != fixture.reference(rows):
                    bad += 1
                    print("   mismatch seed=%d a=%d b=%d" % (seed, a, b))
    check("exact vs reference over 480 generator cases", bad == 0, "bad=%d" % bad)


def memory_peak(rows):
    gc.collect()
    tracemalloc.start()
    try:
        out = solution.replay(rows)
        peak = tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()
    return peak, out


def working_memory():
    worst = 0
    for params, _ in SAMPLES:
        rows = fixture.observations(*params)
        peak, out = memory_peak(rows)
        worst = max(worst, peak)
        check("memory %s peak=%d" % (params, peak), peak <= MEM_BUDGET,
              "peak=%d budget=%d" % (peak, MEM_BUDGET))
    return worst


def median_time(fn, rows, repeats=5):
    times = []
    for _ in range(repeats):
        t0 = time.perf_counter()
        fn(rows)
        times.append(time.perf_counter() - t0)
    times.sort()
    return times[len(times) // 2]


def throughput():
    ratios = []
    for seed in (13, 61, 97):
        rows = fixture.observations(1, 1, seed)
        # warm up both paths
        solution.replay(rows)
        fixture.reference(rows)
        t_fast = median_time(solution.replay, rows)
        t_ref = median_time(fixture.reference, rows)
        ratio = t_ref / t_fast
        ratios.append(ratio)
        check("throughput seed=%d speedup=%.1fx (fast %.1fus ref %.1fms)"
              % (seed, ratio, t_fast * 1e6, t_ref * 1e3),
              ratio >= 3.0, "ratio=%.2f" % ratio)
    return ratios


def main():
    print("python:", sys.version.split()[0], "executable:", sys.executable)
    print("budget: extra Python alloc <= %d bytes\n" % MEM_BUDGET)
    sample_cases()
    order_invariance()
    correctness_vs_reference()
    worst = working_memory()
    print("\nworst observed memory peak: %d bytes (budget %d)" % (worst, MEM_BUDGET))
    ratios = throughput()
    print("speedups:", ["%.1fx" % r for r in ratios])
    print()
    if failures:
        print("FAILED %d check(s): %s" % (len(failures), failures))
        return 1
    print("ALL CHECKS PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
