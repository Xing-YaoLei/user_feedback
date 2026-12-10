"""Local acceptance tests for AI-051 (circular variance of near-coincident phases).

Run with the mandated interpreter:

    /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python -I run_tests.py

Checks:
  1. Every judgement sample matches its reference with relative error <= 1e-7
     (each seed/group compared separately, never averaged across seeds).
  2. The seed-13 archive plus seven revision groups publishes exactly eight
     variances, each matching the reference sequence.
  3. tracemalloc starts only after the inputs are constructed; the extra
     Python allocation peak of the estimator over the whole call period
     (initial archive, seven atomic revisions, all published results and
     persistent state) stays below 8192 bytes.  Input-provider allocations
     (the observation list and the revision messages) are built before
     measurement and are therefore excluded, as the task requires.
  4. Edge cases: empty input, single observation, identical phases, opposite
     phases, full-circle uniform data, large/wrapped centers, and labelled
     (int, phase) tuple observations.
"""

import math
import os
import random
import sys
import tracemalloc

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import fixture  # noqa: E402
from circular_variance import CircularVariance, circular_variance  # noqa: E402

REL_TOL = 1e-7
MEM_LIMIT = 8192

JUDGEMENT = [
    ((0, 0, 13), 0.9848348858909637),
    ((1, 0, 13), 1.5709793847169736e-06),
    ((0, 1, 13), 3.9274498440351817e-07),
    ((1, 1, 13), 3.7455084846328986e-13),
    ((1, 1, 61), 3.577779220754624e-13),
    ((1, 1, 97), 3.8396477183322914e-13),
]

REVISION_REFERENCE = [
    3.7455084846328986e-13,
    3.747776090161232e-13,
    3.698288934219346e-13,
    3.737978770108498e-13,
    3.752314554597425e-13,
    3.759767233742379e-13,
    3.7923586602783357e-13,
    3.808321483105715e-13,
]

failures = []


def check(condition, message):
    if condition:
        print(f"  PASS {message}")
    else:
        print(f"  FAIL {message}")
        failures.append(message)


def relative_error(got, expected):
    if expected == 0.0:
        return abs(got)
    return abs(got - expected) / abs(expected)


def test_judgement_groups():
    print("[1] Judgement groups, compared individually (rel tol 1e-7)")
    worst = 0.0
    for (a, b, seed), expected in JUDGEMENT:
        observations = fixture.observations(a, b, seed)
        got = circular_variance(observations)
        rel = relative_error(got, expected)
        worst = max(worst, rel)
        check(rel <= REL_TOL,
              f"observations({a},{b},{seed}) n={len(observations)} "
              f"got={got:.17g} rel={rel:.3e}")
    print(f"  worst relative error across groups: {worst:.3e}")


def test_revision_stream():
    print("[2] Archive plus seven atomic revision groups (seed 13)")
    observations = fixture.observations(1, 1, 13)
    # Revision messages belong to the input provider; materialize them before
    # the estimator is exercised so they never count as estimator state.
    revision_groups = [list(group) for group in fixture.revisions(observations, 13)]
    check(len(revision_groups) == 7, "exactly seven revision groups provided")

    estimator = CircularVariance()
    estimator.update(observations)
    published = [estimator.variance()]

    for group in revision_groups:
        estimator.revise(group)          # atomic group, given order
        published.append(estimator.variance())  # one publication per group

    check(len(published) == 8, f"eight variances published (got {len(published)})")
    check(estimator.n == len(observations),
          "observation count preserved after all revisions")
    worst = 0.0
    for k, (got, expected) in enumerate(zip(published, REVISION_REFERENCE)):
        rel = relative_error(got, expected)
        worst = max(worst, rel)
        check(rel <= REL_TOL,
              f"publication {k} got={got:.17g} rel={rel:.3e}")
    print(f"  worst relative error across publications: {worst:.3e}")


def test_memory_budget():
    print("[3] Working-memory peak (tracemalloc after input construction)")
    # All input-provider objects exist before measurement starts.
    observations = fixture.observations(1, 1, 97)
    revision_groups = [list(group) for group in fixture.revisions(observations, 97)]

    estimator = CircularVariance()
    tracemalloc.start(1)
    start_current, _ = tracemalloc.get_traced_memory()
    try:
        estimator.update(observations)
        _ = estimator.variance()
        for group in revision_groups:
            estimator.revise(group)
            _ = estimator.variance()
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    peak_delta = peak - start_current
    print(f"  estimator allocation peak over the full call period: "
          f"{peak_delta} bytes (budget {MEM_LIMIT})")
    check(peak_delta <= MEM_LIMIT,
          f"peak {peak_delta} bytes <= {MEM_LIMIT} bytes")

    # The initial batch alone must also stay within budget as n grows.
    big = fixture.observations(1, 1, 18)  # 769 + 18 % 19 = 787 observations
    estimator2 = CircularVariance()
    tracemalloc.start(1)
    start_current, _ = tracemalloc.get_traced_memory()
    try:
        estimator2.update(big)
        _ = estimator2.variance()
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    peak_delta = peak - start_current
    check(peak_delta <= MEM_LIMIT,
          f"initial-batch peak {peak_delta} bytes <= {MEM_LIMIT} bytes")


def test_edge_cases():
    print("[4] Edge cases and input forms")
    check(circular_variance([]) == 0.0, "empty stream gives 0.0")

    single = CircularVariance()
    single.add(0.5)
    check(single.variance() == 0.0, "single observation gives 0.0")

    identical = CircularVariance()
    for _ in range(100):
        identical.add(2.4 + 1e-9)
    check(identical.variance() == 0.0, "identical phases give 0.0")

    opposite = CircularVariance()
    opposite.add(0.0)
    opposite.add(math.pi)
    check(abs(opposite.variance() - 1.0) <= 1e-15,
          "opposite phases give variance 1.0")

    labelled = CircularVariance()
    labelled.add((7, 1.2345))
    labelled.add((8, 1.2345 + 1e-8))
    bare = CircularVariance()
    bare.add(1.2345)
    bare.add(1.2345 + 1e-8)
    check(abs(labelled.variance() - bare.variance()) <= 1e-30,
          "(int label, phase) tuples match bare float phases")

    # Full-circle uniform data against an independent fsum-based reference.
    rng = random.Random(2026)
    data = [rng.uniform(-math.pi, math.pi) for _ in range(2000)]
    got = circular_variance(data)
    n = len(data)
    cn = math.fsum(math.cos(t) for t in data) / n
    sn = math.fsum(math.sin(t) for t in data) / n
    r2 = cn * cn + sn * sn
    reference = (1.0 - r2) / (1.0 + math.sqrt(r2))
    check(relative_error(got, reference) <= 1e-12,
          f"uniform full-circle data rel={relative_error(got, reference):.2e}")

    # Phases concentrated around a very large center (subtraction stress).
    rng = random.Random(7)
    data = [1e6 + 1e-4 * rng.randrange(-20, 21) for _ in range(500)]
    got = circular_variance(data)
    cn = math.fsum(math.cos(t) for t in data) / len(data)
    sn = math.fsum(math.sin(t) for t in data) / len(data)
    r2 = cn * cn + sn * sn
    reference = (1.0 - r2) / (1.0 + math.sqrt(r2))
    check(relative_error(got, reference) <= 1e-9,
          f"large-center concentrated data rel={relative_error(got, reference):.2e}")

    # remove() then re-adding keeps state consistent.
    est = CircularVariance()
    est.add(1.0)
    est.add(1.000001)
    est.remove(1.0)
    est.add(1.000002)
    check(est.n == 2, "remove/add bookkeeping keeps correct count")
    check(est.variance() >= 0.0, "variance stays non-negative after revisions")

    # Revisions using labelled tuples, including label-preserving replacement.
    rows = [(i, 0.3 + 1e-6 * (i % 5)) for i in range(100)]
    est = CircularVariance()
    est.update(rows)
    est.revise([(3, rows[3], (rows[3][0], rows[9][1]))])
    check(est.n == 100, "labelled tuple revision preserves count")


def main():
    test_judgement_groups()
    test_revision_stream()
    test_memory_budget()
    test_edge_cases()
    print()
    if failures:
        print(f"FAILED: {len(failures)} check(s) failed")
        return 1
    print("ALL CHECKS PASSED")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
