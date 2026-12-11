"""Local test entry point for AI-20261211-B04.

Run with the pinned interpreter:

    /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro291-350-20261212/runtime/bin/python -I run_tests.py

Checks, all against the shipped ``B04.py`` fixture and its exact semantics
(last-arrival-wins on duplicated calibration positions, step carry-forward
between positions, earliest-position value left of every knot):

1. Sample replay - tier 0 / seed 17 reproduces the 65 published values and the
   12-value preview from question.json, bit for bit.
2. Cross-seed    - every tier (0, 1) x many seeds is bit-identical to the
   per-row reference, including the 421 x 210 workload.
3. Fuzz / edges  - random cases with heavy duplicates, all-identical knots, and
   queries fully outside the calibrated range; compared to an independent
   scalar oracle.
4. Budget        - median wall time of the vectorised path from inputs already
   resident in memory (preparation + assembly included), compared with the
   per-row baseline on this machine; must be <= 1/10 of it.

Exit status is 0 only if every check passes.
"""

from __future__ import annotations

import json
import os
import statistics
import sys
import time

# Under ``python -I`` the script directory is not on sys.path; add it so the
# sibling modules B04.py (provided baseline) and solution.py resolve.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import torch

import B04
from solution import calibrate, make_solver

torch.set_num_threads(1)

BUDGET_RATIO = 1.0 / 10.0
SEEDS = (0, 1, 2, 7, 17, 42, 123, 999, 2024, 12345)
SAMPLE_PREVIEW = [73.0, 68.0, 73.0, -89.0, 73.0, -58.0,
                  73.0, -89.0, -89.0, -89.0, -89.0, 5.0]


def scalar_oracle(knots, vals, target):
    """Independent re-implementation of the stated rules, scalar per row."""
    rows = []
    for k, z, req in zip(knots.tolist(), vals.tolist(), target.tolist()):
        d = dict(zip(k, z))                 # last arrival wins
        keys = sorted(d)
        row = []
        for q in req:
            chosen = keys[0]                # left of every knot -> earliest
            for x in keys:
                if x <= q:
                    chosen = x
                else:
                    break
            row.append(d[chosen])
        rows.append(row)
    return torch.tensor(rows, dtype=torch.int64)


def check_sample_replay() -> dict:
    fx, _ = B04.fixture(17, 0)
    got = calibrate(fx["knots"], fx["vals"], fx["target"])
    ok_shape = list(got.shape) == [5, 13]
    ok_count = got.numel() == 65
    ok_head = got.ravel()[:12].tolist() == [int(x) for x in SAMPLE_PREVIEW]
    # full bit-for-bit comparison against the baseline reference
    _, ref = B04.fixture(17, 0)
    want = ref()
    ok_ref = got.dtype == want.dtype and torch.equal(got, want)
    # the make_solver adapter must agree too
    ok_adapter = torch.equal(make_solver(fx)(), got)
    return {
        "name": "sample_replay",
        "pass": bool(ok_shape and ok_count and ok_head and ok_ref and ok_adapter),
        "detail": {"shape": list(got.shape), "count": got.numel(),
                   "preview_matches": ok_head, "exact_vs_reference": ok_ref,
                   "adapter_matches": ok_adapter},
    }


def check_cross_seed() -> dict:
    failures = []
    cases = 0
    for tier in (0, 1):
        for seed in SEEDS:
            fx, ref = B04.fixture(seed, tier)
            got = calibrate(fx["knots"], fx["vals"], fx["target"])
            want = ref()
            cases += 1
            if got.shape != want.shape or got.dtype != want.dtype \
                    or not torch.equal(got, want):
                failures.append({"tier": tier, "seed": seed,
                                 "shape": list(got.shape),
                                 "dtype": str(got.dtype)})
    return {
        "name": "cross_seed",
        "pass": not failures,
        "detail": {"cases": cases, "failures": failures[:5]},
    }


def check_fuzz_and_edges() -> dict:
    failures = []
    cases = 0
    g = torch.Generator().manual_seed(20261211)

    # --- random fuzz, including tight coordinate ranges that force duplicates -
    for trial in range(120):
        n = int(torch.randint(1, 10, (1,), generator=g))
        t = int(torch.randint(1, 30, (1,), generator=g))
        q = int(torch.randint(1, 40, (1,), generator=g))
        if trial % 3 == 0:
            lo, hi = -3, 4           # many repeated positions
        elif trial % 3 == 1:
            lo, hi = -2, 2
        else:
            lo, hi = -40, 45
        knots = torch.randint(lo, hi, (n, t), generator=g)
        vals = torch.randint(-100, 100, (n, t), generator=g, dtype=torch.int64)
        target = torch.randint(lo - 10, hi + 10, (n, q), generator=g)
        got = calibrate(knots, vals, target)
        want = scalar_oracle(knots, vals, target)
        cases += 1
        if not torch.equal(got, want):
            bad = (got != want).nonzero()
            failures.append({"trial": trial, "first_bad": bad[:1].tolist()})

    # --- hand-built edge cases -------------------------------------------------
    # all knots identical: only the last value survives, every query returns it
    knots = torch.tensor([[5, 5, 5, 5], [0, 0, 0, 0]])
    vals = torch.tensor([[1, 2, 3, 4], [7, 8, 9, 10]])
    target = torch.tensor([[-100, 4, 5, 6, 100], [-1, 0, 1, 2, 3]])
    got = calibrate(knots, vals, target)
    want = scalar_oracle(knots, vals, target)
    cases += 1
    if not torch.equal(got, want):
        failures.append({"case": "all_identical", "got": got.tolist(),
                         "want": want.tolist()})

    # every query left of every knot: earliest-position value for the whole row
    knots = torch.tensor([[10, -5, 0, 7]])
    vals = torch.tensor([[1, 2, 3, 4]])
    target = torch.tensor([[-50, -40, -6]])
    got = calibrate(knots, vals, target)
    want = scalar_oracle(knots, vals, target)
    cases += 1
    if not torch.equal(got, want):
        failures.append({"case": "all_left", "got": got.tolist(),
                         "want": want.tolist()})

    # every query right of every knot: last-position value for the whole row
    target = torch.tensor([[11, 50, 500]])
    got = calibrate(knots, vals, target)
    want = scalar_oracle(knots, vals, target)
    cases += 1
    if not torch.equal(got, want):
        failures.append({"case": "all_right", "got": got.tolist(),
                         "want": want.tolist()})

    # single calibration point per row
    knots = torch.tensor([[0], [-3], [9]])
    vals = torch.tensor([[11], [22], [33]])
    target = torch.tensor([[-5, 0, 5], [-9, -3, 0], [1, 9, 99]])
    got = calibrate(knots, vals, target)
    want = scalar_oracle(knots, vals, target)
    cases += 1
    if not torch.equal(got, want):
        failures.append({"case": "single_knot", "got": got.tolist(),
                         "want": want.tolist()})

    # negative positions and values, repeated positions with later overrides
    knots = torch.tensor([[-2, -2, 4, -2, 4], [3, 1, 3, 1, 3]])
    vals = torch.tensor([[5, 6, 7, 8, 9], [-1, -2, -3, -4, -5]])
    target = torch.tensor([[-3, -2, 0, 4, 8], [0, 1, 2, 3, 4]])
    got = calibrate(knots, vals, target)
    want = scalar_oracle(knots, vals, target)
    cases += 1
    if not torch.equal(got, want):
        failures.append({"case": "override", "got": got.tolist(),
                         "want": want.tolist()})

    return {
        "name": "fuzz_and_edges",
        "pass": not failures,
        "detail": {"cases": cases, "failures": failures[:5]},
    }


def _median_ms(fn, repeats, warmup=25):
    for _ in range(warmup):
        fn()
    samples = []
    for _ in range(repeats):
        t0 = time.perf_counter_ns()
        fn()
        samples.append((time.perf_counter_ns() - t0) / 1e6)
    return statistics.median(samples)


def check_budget(repeats=201) -> dict:
    fx, ref = B04.fixture(17, 1)
    knots, vals, target = fx["knots"], fx["vals"], fx["target"]

    solver = make_solver(fx)
    # correctness guard inside the timed shape
    assert torch.equal(solver(), ref())

    fast_ms = _median_ms(solver, repeats)
    ref_ms = _median_ms(ref, max(31, repeats // 4))
    ratio = fast_ms / ref_ms
    return {
        "name": "budget",
        "pass": bool(ratio <= BUDGET_RATIO),
        "detail": {
            "shape": list(knots.shape) + [target.shape[1]],
            "fast_median_ms": round(fast_ms, 6),
            "reference_median_ms": round(ref_ms, 6),
            "ratio": round(ratio, 4),
            "budget_ratio": round(BUDGET_RATIO, 4),
            "speedup": round(1.0 / ratio, 2) if ratio else None,
        },
    }


def main() -> int:
    torch.set_num_threads(1)
    checks = [
        check_sample_replay(),
        check_cross_seed(),
        check_fuzz_and_edges(),
        check_budget(),
    ]
    report = {
        "pass": all(c["pass"] for c in checks),
        "torch": torch.__version__,
        "threads": torch.get_num_threads(),
        "checks": checks,
    }
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report["pass"] else 1


if __name__ == "__main__":
    sys.exit(main())
