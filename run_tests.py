#!/usr/bin/env python3
"""Local test entry point for AI-20261211-B02.

Run with the pinned interpreter:

    /Users/yaoleyxing/.../runtime/bin/python run_tests.py

Checks, in order:

1. Sample replay  - tier 0 / seed 17 reproduces the 108 published values
                    from question.json, bit for bit.
2. Exhaustive     - every integer reading d in [-327, 327] against every
                    even denominator in [2, 32], compared to an exact
                    ``fractions.Fraction`` round-half-to-even oracle
                    (before the zero offset / saturation).
3. Cross-seed     - tier 0 and tier 1 over several seeds, exact equality
                    with the per-row reference from B02.py.
4. Budget         - median wall time of the vectorised path from inputs
                    already resident in memory, compared with the per-row
                    baseline on this machine; must be <= 1/3 of it.

Exit status is 0 only if every check passes.
"""

from __future__ import annotations

import json
import os
import statistics
import sys
import time
from fractions import Fraction

# Under ``python -I`` the script directory is not on sys.path; add it so the
# sibling modules B02.py (provided baseline) and solution.py resolve.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import torch

import B02
from solution import quantize

torch.set_num_threads(1)

BUDGET_RATIO = 1.0 / 3.0


def per_row_reference(d, den, zero):
    """The reference exactly as B02.fixture defines it."""
    return torch.stack(
        [torch.round(row.double() / k) + z for row, k, z in zip(d, den, zero)]
    ).clamp(-128, 127)


def round_half_even_exact(numer: int, denom: int) -> int:
    """Exact round-half-to-even of numer/denom, denom > 0."""
    fr = Fraction(numer, denom)
    floor = fr.numerator // fr.denominator  # Python floors, correct for negatives
    rem = fr - floor
    if rem > Fraction(1, 2):
        return floor + 1
    if rem < Fraction(1, 2):
        return floor
    return floor if floor % 2 == 0 else floor + 1


def quantize_scalar(d: int, den: int, zero: int) -> float:
    """Reference pipeline for one reading, clamped to the signed 8-bit range."""
    v = round_half_even_exact(d, den) + zero
    return float(max(-128, min(127, v)))


def check_sample_replay() -> dict:
    expected = [
        -63.0, -72.0, -74.0, -66.0, -75.0, -81.0, -78.0, -76.0,
        -71.0, -69.0, -75.0, -74.0,
    ]
    fx, _ = B02.fixture(17, 0)
    got = quantize(fx["d"], fx["den"], fx["zero"])
    ok_shape = list(got.shape) == [9, 12]
    ok_count = got.numel() == 108
    ok_head = got.ravel()[:12].tolist() == expected
    ref = per_row_reference(fx["d"], fx["den"], fx["zero"])
    ok_ref = torch.equal(got, ref)
    return {
        "name": "sample_replay",
        "pass": bool(ok_shape and ok_count and ok_head and ok_ref),
        "detail": {"shape": list(got.shape), "count": got.numel(),
                   "head_matches": ok_head, "exact_vs_reference": ok_ref},
    }


def check_exhaustive_rounding() -> dict:
    readings = torch.arange(-327, 328, dtype=torch.int64)
    bad = []
    total = 0
    for den in range(2, 33, 2):
        for zero_val in (0, -95, 94):
            den_t = torch.full((readings.numel(), 1), den, dtype=torch.int64)
            zero_t = torch.full((readings.numel(), 1), zero_val, dtype=torch.int64)
            got = quantize(readings.reshape(-1, 1), den_t, zero_t).ravel().tolist()
            for d, g in zip(readings.tolist(), got):
                total += 1
                want = quantize_scalar(d, den, zero_val)
                if g != want:
                    bad.append([d, den, zero_val, g, want])
                    if len(bad) > 20:
                        break
            if len(bad) > 20:
                break
        if len(bad) > 20:
            break
    return {
        "name": "exhaustive_rounding",
        "pass": not bad,
        "detail": {"cases": total, "mismatches": len(bad), "first": bad[:5]},
    }


def check_cross_seed(seeds=(0, 1, 7, 17, 42, 1234)) -> dict:
    failures = []
    cases = 0
    for tier in (0, 1):
        for seed in seeds:
            fx, _ = B02.fixture(seed, tier)
            d, den, zero = fx["d"], fx["den"], fx["zero"]
            got = quantize(d, den, zero)
            ref = per_row_reference(d, den, zero)
            cases += 1
            if got.dtype != ref.dtype or got.shape != ref.shape or not torch.equal(got, ref):
                failures.append({"tier": tier, "seed": seed,
                                 "dtype": str(got.dtype), "shape": list(got.shape)})
    return {
        "name": "cross_seed",
        "pass": not failures,
        "detail": {"cases": cases, "failures": failures[:5]},
    }


def _median_ms(fn, args, repeats, warmup=25):
    for _ in range(warmup):
        fn(*args)
    samples = []
    for _ in range(repeats):
        t0 = time.perf_counter_ns()
        fn(*args)
        samples.append((time.perf_counter_ns() - t0) / 1e6)
    return statistics.median(samples)


def check_budget(repeats=201) -> dict:
    fx, _ = B02.fixture(17, 1)
    d, den, zero = fx["d"], fx["den"], fx["zero"]
    # Inputs are already resident in memory; timing covers preparation
    # (allocation/dtype conversion) and assembling the result.
    fast_ms = _median_ms(quantize, (d, den, zero), repeats)
    ref_ms = _median_ms(per_row_reference, (d, den, zero), max(31, repeats // 4))
    ratio = fast_ms / ref_ms
    return {
        "name": "budget",
        "pass": bool(ratio <= BUDGET_RATIO),
        "detail": {
            "shape": list(d.shape),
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
        check_exhaustive_rounding(),
        check_cross_seed(),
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
