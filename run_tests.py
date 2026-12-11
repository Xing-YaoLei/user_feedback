"""Local test / benchmark entry for AI-20261211-S12.

Run with the pinned interpreter, single-threaded:

    <python> -I run_tests.py

Checks:
  * exact output equality with the S12.py reference on both fixture tiers
    and many seeds (including the seed-17 preview [4,-5,34,26,20]);
  * handcrafted edge cases (all-zero weights, single records, negative
    scores, weights that exceed 2**53 to exercise exact paths);
  * all three implementation paths agree with the reference;
  * median runtime (data resident in memory, preparation + assembly
    included) is below 40% of the reference median on the 100k tier.
"""

import os

# Pin single-threaded numeric backends before importing numpy.
for _var in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS",
             "NUMEXPR_NUM_THREADS", "VECLIB_MAXIMUM_THREADS"):
    os.environ[_var] = "1"

import json
import sys
import time
from pathlib import Path
from statistics import median

# Isolated mode (-I) in this runtime omits the script directory; add it.
sys.path.insert(0, str(Path(__file__).resolve().parent))

import numpy as np

import S12
from s12_fast import THRESHOLDS, weighted_quantile_scores


def reference_from_fixture(rng, tier):
    data, ref = S12.fixture(rng, tier)
    return data, ref


def test_fixture_equality():
    print("== correctness against S12 reference ==")
    # Tier 0, seed 17 must reproduce the published preview exactly.
    data, ref = reference_from_fixture(np.random.default_rng(17), 0)
    got = weighted_quantile_scores(data["x"], data["w"], THRESHOLDS)
    want = ref()
    assert got == want == [4, -5, 34, 26, 20], (got, want)
    print(f"  tier0 seed17 preview OK: {got}")

    # Both tiers across many seeds.
    for tier in (0, 1):
        for seed in range(25):
            data, ref = reference_from_fixture(np.random.default_rng(seed), tier)
            got = weighted_quantile_scores(data["x"], data["w"], THRESHOLDS)
            want = ref()
            assert got == want, f"tier={tier} seed={seed}: {got} != {want}"
    print("  tier0/1 over 25 seeds each: exact match")


def test_edge_cases():
    print("== handcrafted edge cases ==")
    rng = np.random.default_rng(0)

    # All-zero weights: condition 0*v >= 0*u holds at the smallest score.
    x = rng.integers(-20, 35, 500).astype(np.int64)
    w = np.zeros(500, dtype=np.int64)
    got = weighted_quantile_scores(x, w)
    assert got == [int(x.min())] * 5, got
    print("  all-zero weights -> smallest score:", got[0])

    # Single positive-weight record.
    x = np.array([7], dtype=np.int64)
    w = np.array([3], dtype=np.int64)
    assert weighted_quantile_scores(x, w) == [7] * 5
    print("  single record OK")

    # Zero-weight rows mixed in must not change proportions.
    x = np.array([0, 1, 2, 3, 4], dtype=np.int64)
    w = np.array([5, 0, 0, 0, 5], dtype=np.int64)
    got = weighted_quantile_scores(x, w)
    # total=10; thresholds need 5,4,10,9,9 -> scores 0,0,4,4,4
    assert got == [0, 0, 4, 4, 4], got
    print("  zero-weight rows ignored:", got)

    # One-unit difference between two heavy piles (the title scenario).
    x = np.array([-1, 1], dtype=np.int64)
    w = np.array([100, 101], dtype=np.int64)
    got = weighted_quantile_scores(x, w)
    # total=201; ceil halves =101 -> score 1; ceil(201/3)=67 -> -1;
    # ceil(201*99/100)=199 -> 1; ceil(.9*201)=181 -> 1; ceil(201*14/17)=166 -> 1
    assert got == [1, -1, 1, 1, 1], got
    print("  one-unit weight gap:", got)

    # Huge individual weights force the exact (int64 / bigint) paths.
    x = np.array([-1, 1, 100], dtype=np.int64)
    w = np.array([1 << 50, (1 << 50) + 1, 1], dtype=np.int64)  # int64-safe
    got = weighted_quantile_scores(x, w)
    # Compare with the pure-Python definition directly.
    totals = {}
    for zi, ci in zip(x.tolist(), w.tolist()):
        totals[int(zi)] = totals.get(int(zi), 0) + int(ci)
    total = sum(totals.values())
    want = []
    for u, v in THRESHOLDS:
        mass = 0
        for z, c in sorted(totals.items()):
            mass += c
            if mass * v >= total * u:
                want.append(z)
                break
    assert got == want, (got, want)
    print("  int64 exact path (weights ~2^50):", got)

    # Bigint path: total exceeds int64.
    x = np.array([-1, 1], dtype=np.int64)
    w = np.array([1 << 62, (1 << 62) + 1], dtype=np.int64)  # total > int64 max
    got = weighted_quantile_scores(x, w)
    totals = {int(zi): int(ci) for zi, ci in zip(x.tolist(), w.tolist())}
    total = sum(totals.values())
    want = []
    for u, v in THRESHOLDS:
        mass = 0
        for z, c in sorted(totals.items()):
            mass += c
            if mass * v >= total * u:
                want.append(z)
                break
    assert got == want, (got, want)
    print("  bigint fallback path (total > int64):", got)


def test_path_coverage():
    print("== implementation path coverage ==")
    rng = np.random.default_rng(7)

    def pyref(xx, ww):
        totals = {}
        for z, c in zip(xx.tolist(), ww.tolist()):
            totals[int(z)] = totals.get(int(z), 0) + int(c)
        total = sum(totals.values())
        out = []
        for u, v in THRESHOLDS:
            mass = 0
            for z, c in sorted(totals.items()):
                mass += c
                if mass * v >= total * u:
                    out.append(z)
                    break
        return out

    # 1) float64-exact lane: dense range, total < 2**53.
    x = rng.integers(-20, 35, 100000)
    w = rng.integers(0, 17, 100000, dtype=np.int64)
    assert int(w.sum()) < (1 << 53)
    got = weighted_quantile_scores(x, w)
    assert got == pyref(x, w)
    print("  float64-exact dense lane OK:", got)

    # 2) int64 dense lane (np.add.at): dense range, 2**53 <= total < 2**63.
    #    A single heavy row per score keeps the sum below int64 max.
    x2 = np.arange(-20, 35, dtype=np.int64)
    w2 = np.full(55, 1 << 50, dtype=np.int64)          # total ~6.2e16
    assert (1 << 53) <= int(w2.sum()) < (1 << 63)
    got2 = weighted_quantile_scores(x2, w2)
    assert got2 == pyref(x2, w2)
    print("  int64 add.at dense lane OK:", got2)

    # 3) int64 sparse lane: huge score span forces the sort/reduceat path.
    xs = rng.integers(-(1 << 40), 1 << 40, 100000)
    ws = rng.integers(0, 17, 100000, dtype=np.int64)
    got3 = weighted_quantile_scores(xs, ws)
    assert got3 == pyref(xs, ws)
    print("  sort/reduceat sparse lane OK:", got3)

    # 4) bigint fallback: total exceeds int64.
    xb = np.array([-1, 1, 2], dtype=np.int64)
    wb = np.array([1 << 62, (1 << 62) + 7, 3], dtype=np.int64)
    got4 = weighted_quantile_scores(xb, wb)
    assert got4 == pyref(xb, wb)
    print("  bigint fallback lane OK:", got4)

    # 5) negative-wrap detection on the int64 accumulator.
    xw = np.array([0, 1], dtype=np.int64)
    ww = np.array([1 << 62, 1 << 62], dtype=np.int64)   # sum = 2**63, wraps
    got5 = weighted_quantile_scores(xw, ww)
    assert got5 == pyref(xw, ww)
    print("  int64 overflow -> bigint OK:", got5)


def test_randomized_exactness():
    print("== randomized exactness (varied shapes, weights, ranges) ==")
    rng = np.random.default_rng(2026)

    def pyref(xx, ww):
        totals = {}
        for z, c in zip(xx.tolist(), ww.tolist()):
            if c:
                totals[int(z)] = totals.get(int(z), 0) + int(c)
        if not totals:
            return [int(xx.min())] * len(THRESHOLDS)
        total = sum(totals.values())
        out = []
        for u, v in THRESHOLDS:
            mass = 0
            for z, c in sorted(totals.items()):
                mass += c
                if mass * v >= total * u:
                    out.append(z)
                    break
        return out

    for trial in range(200):
        n = int(rng.integers(1, 500))
        wide = trial % 3 == 0
        if wide:
            x = rng.integers(-(1 << 30), 1 << 30, n)
        else:
            x = rng.integers(-20, 35, n)
        heavy = trial % 4 == 0
        if heavy:
            w = rng.integers(0, 5, n, dtype=np.int64) * (1 << 48)
        else:
            w = rng.integers(0, 20, n, dtype=np.int64)
        if trial % 7 == 0:
            w[: max(1, n // 3)] = 0  # many zero weights
        got = weighted_quantile_scores(x, w)
        want = pyref(x, w)
        assert got == want, (trial, got, want)
    print("  200 randomized trials exact")


def benchmark(repeats=201):
    print(f"== timing (single-threaded, {repeats} repeats, median) ==")
    data, ref = S12.fixture(np.random.default_rng(17), 1)
    x, w = data["x"], data["w"]

    # Warm up.
    for _ in range(5):
        ref()
        weighted_quantile_scores(x, w)

    base_times, fast_times = [], []
    for _ in range(repeats):
        t0 = time.perf_counter_ns()
        want = ref()
        t1 = time.perf_counter_ns()
        got = weighted_quantile_scores(x, w)
        t2 = time.perf_counter_ns()
        base_times.append((t1 - t0) / 1e6)
        fast_times.append((t2 - t1) / 1e6)
        assert got == want

    base_med, fast_med = median(base_times), median(fast_times)
    ratio = fast_med / base_med
    print(f"  reference median : {base_med:9.4f} ms")
    print(f"  optimized median : {fast_med:9.4f} ms")
    print(f"  ratio            : {ratio:9.3f} (must be < 0.40)")
    assert ratio < 0.40, f"speed target missed: {ratio:.3f}"
    print("  speed target met")
    return dict(reference_ms=base_med, optimized_ms=fast_med, ratio=ratio,
                result=got)


if __name__ == "__main__":
    test_fixture_equality()
    test_edge_cases()
    test_path_coverage()
    test_randomized_exactness()
    stats = benchmark()
    print()
    print(json.dumps(stats, ensure_ascii=False))
    print("ALL TESTS PASSED")
