"""Local test entry for AI-20261211-S20.

Run with the fixed interpreter, single-threaded::

    OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 MKL_NUM_THREADS=1 \\
        <python> run_tests.py

Checks
------
1. Functional: replay the provided fixture generator (S20.py) for tiers
   0/1/2 and several seeds; the solution must match the reference PAVA
   bit-for-bit (with a 1e-10 relative-error assertion as the stated bound).
2. Ordering / shape: output is non-decreasing and contains one entry per
   tier with positive weight (empty tiers skipped).
3. Heavy records: weighted observations on re-weighted tiers remain exact.
4. Edge cases: single tier, all-zero weights, all-zero / all-one outcomes,
   strictly decreasing data.
5. Timing: median over repeats, timed from in-memory inputs including
   preparation and assembly; the solution must be at least 10x faster than
   the reference on the 147k-record tier.
"""

from __future__ import annotations

import importlib.util
import statistics
import sys
import time
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
WORKSPACE = HERE.parent
sys.path.insert(0, str(HERE))

from isotonic import isotonic_calibration  # noqa: E402


def _load_s20():
    spec = importlib.util.spec_from_file_location("s20_baseline", WORKSPACE / "S20.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


S20 = _load_s20()

PASS = "PASS"
FAIL = "FAIL"
failures = []


def check(name: str, condition: bool, detail: str = "") -> None:
    status = PASS if condition else FAIL
    print(f"[{status}] {name}" + (f" -- {detail}" if detail else ""))
    if not condition:
        failures.append(name)


def _max_rel_err(got: np.ndarray, ref: np.ndarray) -> float:
    got = np.asarray(got, dtype=np.float64)
    ref = np.asarray(ref, dtype=np.float64)
    if got.shape != ref.shape:
        return float("inf")
    denom = np.maximum(np.abs(ref), 1e-300)
    return float(np.max(np.abs(got - ref) / denom))


def functional_against_baseline() -> None:
    print("== functional: replay fixtures against S20 reference ==")
    for tier in (0, 1, 2):
        for seed in (17, 1, 42, 2024):
            rng = np.random.default_rng(seed)
            data, reference = S20.fixture(rng, tier)
            t, y, w = data["t"], data["y"], data["w"]
            ref = np.asarray(reference())
            got = isotonic_calibration(t, y, w)

            check(
                f"tier={tier} seed={seed} shape",
                got.shape == ref.shape,
                f"got {got.shape} ref {ref.shape}",
            )
            bitwise = np.array_equal(got, ref)
            rel = _max_rel_err(got, ref)
            check(f"tier={tier} seed={seed} bit-identical to reference", bitwise)
            check(
                f"tier={tier} seed={seed} relative error <= 1e-10",
                rel <= 1e-10,
                f"max rel err = {rel:.3e}",
            )
            check(
                f"tier={tier} seed={seed} non-decreasing",
                bool(np.all(got[1:] >= got[:-1])),
            )
            # One output per positive-weight tier.
            mass = np.zeros(int(t.max()) + 1, dtype=np.int64)
            np.add.at(mass, t, w)
            check(
                f"tier={tier} seed={seed} skips empty tiers",
                got.shape[0] == int(np.count_nonzero(mass)),
                f"{got.shape[0]} outputs vs {int(np.count_nonzero(mass))} positive tiers",
            )


def _pava_block_rates(s_arr: np.ndarray, m_arr: np.ndarray) -> np.ndarray:
    """Independent PAVA; expand constant block rates back to one per tier."""
    ss: list[int] = []
    mm: list[int] = []
    counts: list[int] = []
    for s, m in zip(s_arr.tolist(), m_arr.tolist(), strict=True):
        ss.append(int(s))
        mm.append(int(m))
        counts.append(1)
        while len(mm) > 1 and ss[-2] * mm[-1] > ss[-1] * mm[-2]:
            sh, mh, ch = ss.pop(), mm.pop(), counts.pop()
            ss[-1] += sh
            mm[-1] += mh
            counts[-1] += ch
    rates = np.empty(sum(counts), dtype=np.float64)
    pos = 0
    for s, m, c in zip(ss, mm, counts, strict=True):
        rates[pos : pos + c] = s / m
        pos += c
    return rates


def heavy_record_accuracy() -> None:
    print("== heavy-weight record accuracy ==")
    rng = np.random.default_rng(17)
    data, _ = S20.fixture(rng, 1)
    t, y, w = data["t"], data["y"], data["w"]

    mass = np.zeros(int(t.max()) + 1, dtype=np.int64)
    success = np.zeros_like(mass)
    np.add.at(mass, t, w)
    np.add.at(success, t, y * w)

    heavy_tiers = np.flatnonzero(mass >= 10**7)
    check("fixture contains re-weighted (1e7-scale) tiers", heavy_tiers.size > 0,
          f"{heavy_tiers.size} heavy tiers")

    active = np.flatnonzero(mass)
    got = isotonic_calibration(t, y, w)
    exact_rates = _pava_block_rates(success[active], mass[active])

    # Every output must equal the ratio of exact integer block aggregates.
    rel = float(
        np.max(np.abs(got - exact_rates) / np.maximum(np.abs(exact_rates), 1e-300))
    )
    check("all outputs equal exact integer block ratios (rel < 1e-15)", rel < 1e-15,
          f"max rel={rel:.3e}")

    # The aggregates themselves must be exact integers (no float collation
    # drift), verified against a second independent accumulation.
    mass2 = np.zeros_like(mass)
    success2 = np.zeros_like(success)
    for ti, yi, wi in zip(t.tolist(), y.tolist(), w.tolist(), strict=True):
        mass2[ti] += wi
        success2[ti] += yi * wi
    check("integer collation exact vs element-wise accumulation",
          np.array_equal(mass, mass2) and np.array_equal(success, success2))


def edge_cases() -> None:
    print("== edge cases ==")

    # Single positive tier.
    t = np.array([0, 0, 0], dtype=np.int64)
    y = np.array([1, 0, 1], dtype=np.int64)
    w = np.array([1, 1, 1], dtype=np.int64)
    got = isotonic_calibration(t, y, w)
    check("single tier", got.shape == (1,) and got[0] == 2 / 3, str(got))

    # All-zero weights -> no positive tier -> empty output.
    t = np.array([0, 1, 2], dtype=np.int64)
    y = np.array([1, 0, 1], dtype=np.int64)
    w = np.array([0, 0, 0], dtype=np.int64)
    got = isotonic_calibration(t, y, w)
    check("all zero weights yields empty output", got.shape == (0,), str(got))

    # Empty input.
    got = isotonic_calibration(
        np.empty(0, np.int64), np.empty(0, np.int64), np.empty(0, np.int64)
    )
    check("empty input yields empty output", got.shape == (0,))

    # All-zero outcomes -> zeros; all-one -> ones.
    t = np.array([0, 1, 2], dtype=np.int64)
    w = np.ones(3, dtype=np.int64)
    got0 = isotonic_calibration(t, np.zeros(3, np.int64), w)
    got1 = isotonic_calibration(t, np.ones(3, np.int64), w)
    check("all-zero outcomes -> 0.0", np.array_equal(got0, np.zeros(3)))
    check("all-one outcomes -> 1.0", np.array_equal(got1, np.ones(3)))

    # Strictly decreasing raw rates must be pooled into one flat block.
    t = np.array([0, 0, 1, 1, 2, 2], dtype=np.int64)
    y = np.array([1, 1, 1, 0, 0, 0], dtype=np.int64)
    w = np.ones(6, dtype=np.int64)
    got = isotonic_calibration(t, y, w)
    check("decreasing rates pooled flat", np.allclose(got, got[0]) and got.shape == (3,), str(got))

    # Tiers with gaps: labels 0, 5, 9 only -> 3 outputs, gaps skipped.
    t = np.array([0, 0, 5, 5, 9, 9], dtype=np.int64)
    y = np.array([0, 1, 0, 0, 1, 1], dtype=np.int64)
    w = np.ones(6, dtype=np.int64)
    got = isotonic_calibration(t, y, w)
    check("gaps between tiers skipped", got.shape == (3,) and np.all(np.diff(got) >= 0), str(got))

    # Floating-weight fallback path.
    t = np.array([0, 0, 1, 1], dtype=np.int64)
    y = np.array([1, 0, 1, 1], dtype=np.int64)
    w = np.array([1.0, 1.0, 1.0, 1.0])
    got = isotonic_calibration(t, y, w)
    check("float weights fallback", got.shape == (2,) and got[0] <= got[1], str(got))

    # Aggregates beyond the int64 ceiling: bigint path stays exact.
    t = np.array([0, 1, 2, 3], dtype=np.int64)
    y = np.array([1, 0, 1, 0], dtype=np.int64)
    w = np.array([9_000_000_000_000_000_000, 1, 1, 9_000_000_000_000_000_000], dtype=np.int64)
    got = isotonic_calibration(t, y, w)
    exact_mean = sum(int(a * b) for a, b in zip(y.tolist(), w.tolist(), strict=True)) / sum(
        int(x) for x in w.tolist()
    )
    check(
        "weights above 2^63 use exact bigint collation",
        got.shape == (4,) and all(abs(p - exact_mean) <= 1e-12 for p in got),
        str(got),
    )


def timing() -> None:
    print("== timing: 147k records, median of repeats (single-threaded) ==")
    rng = np.random.default_rng(17)
    data, reference = S20.fixture(rng, 1)
    t, y, w = data["t"], data["y"], data["w"]

    repeats = 21
    ref_times, sol_times = [], []
    for _ in range(repeats):
        start = time.perf_counter_ns()
        ref = reference()
        ref_times.append((time.perf_counter_ns() - start) / 1e6)

        start = time.perf_counter_ns()
        sol = isotonic_calibration(t, y, w)
        sol_times.append((time.perf_counter_ns() - start) / 1e6)

    ref_ms = statistics.median(ref_times)
    sol_ms = statistics.median(sol_times)
    speedup = ref_ms / sol_ms if sol_ms > 0 else float("inf")
    print(
        f"reference median: {ref_ms:.4f} ms | "
        f"solution median: {sol_ms:.4f} ms | speedup: {speedup:.1f}x"
    )
    check("solution >= 10x faster than reference", speedup >= 10.0, f"{speedup:.1f}x")
    check("timed outputs still match reference", np.array_equal(sol, np.asarray(ref)))


def main() -> int:
    functional_against_baseline()
    heavy_record_accuracy()
    edge_cases()
    timing()
    print()
    if failures:
        print(f"{len(failures)} check(s) FAILED: {failures}")
        return 1
    print("ALL CHECKS PASSED")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
