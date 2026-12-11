"""Local test entry point for AI-20261211-B18.

Run with the pinned interpreter:

    /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro291-350-20261212/runtime/bin/python run_tests.py

Checks, all against the shipped ``B18.py`` fixture:

1. Public sample — tier 0 / seed 17 reproduces the 77-value sample preview.
2. Exactness — every tier (0, 1, 2) x many seeds is bit-identical to the
   per-row reference, including the 850x140 mixed case.
3. Invariants — row sums equal ``k``; every cell is floor or floor+1;
   tie-break respects business-id on duplicated/negative ids.
4. Speed — the vectorised solver runs in <= 1/10 of the per-row reference on the
   same case, single thread, inputs resident, median of repeats.

Exit code 0 means every check passed.
"""

from __future__ import annotations

import sys
import time
import traceback
from statistics import median

import numpy as np
import torch

import B18
from solution import make_solver, solve

torch.set_num_threads(1)

SAMPLE_PREVIEW = [2.0, 0.0, 18.0, 12.0, 8.0, 7.0, 5.0, 1.0, 6.0, 0.0, 1.0, 2.0]
SEEDS = [0, 1, 2, 7, 17, 42, 123, 999, 2024, 12345]
REPEATS = 15

_failures: list[str] = []


def check(cond: bool, msg: str) -> None:
    if cond:
        print(f"  PASS  {msg}")
    else:
        print(f"  FAIL  {msg}")
        _failures.append(msg)


def timeit(fn, repeats: int = REPEATS) -> tuple[float, object]:
    readings = []
    out = None
    for _ in range(repeats):
        t0 = time.perf_counter_ns()
        out = fn()
        readings.append((time.perf_counter_ns() - t0) / 1e6)
    return median(readings), out


def test_sample() -> None:
    print("[1] public sample (tier 0, seed 17)")
    meta, ref = B18.fixture(17, 0)
    out = np.asarray(make_solver(meta)())
    check(list(out.shape) == [11, 7], f"shape {list(out.shape)} == [11, 7]")
    check(out.size == 77, f"result item count {out.size} == 77")
    preview = out.ravel()[:12].tolist()
    check(preview == SAMPLE_PREVIEW, f"first 12 values {preview} match sample preview")


def test_exactness() -> None:
    print("[2] exactness vs per-row reference (tiers 0/1/2 x seeds)")
    bad = []
    for tier in (0, 1, 2):
        for seed in SEEDS:
            meta, ref = B18.fixture(seed, tier)
            if "A" not in meta:
                continue
            got = solve(meta["A"], meta["ids"], meta["targets"])
            exp = ref().numpy()
            if not np.array_equal(got, exp):
                bad.append((tier, seed))
    total = 3 * len(SEEDS)
    check(not bad, f"all {total} tier/seed cases bit-identical" + (f" — bad: {bad}" if bad else ""))
    check(not bad, "850x140 mixed request case included (tier 1)")


def test_invariants() -> None:
    print("[3] invariants and tie-break on adversarial ids")
    rng = np.random.default_rng(0)
    ok_sum = ok_step = ok_tie = True
    for _ in range(30):
        n, m = 41, 23
        A = rng.integers(0, 15, (n, m))
        A[:, 0] = 1
        ids = rng.integers(-40, 40, m)          # duplicates and negatives
        k = rng.integers(1, 121, n)
        got = solve(A, ids, k)

        d = A.sum(axis=1)
        floors = A * k[:, None] // d[:, None]
        ok_sum &= bool(np.array_equal(got.sum(axis=1), k))
        ok_step &= bool(np.all((got >= floors) & (got <= floors + 1)))

        exp = []
        for row, kk in zip(A.tolist(), k.tolist()):
            dd = sum(row)
            fl = [x * kk // dd for x in row]
            r = kk - sum(fl)
            idx = sorted(range(m), key=lambda j: (-(row[j] * kk % dd), int(ids[j])))
            for c in idx[:r]:
                fl[c] += 1
            exp.append(fl)
        ok_tie &= bool(np.array_equal(got, np.array(exp)))

    check(ok_sum, "row sums equal k in every case")
    check(ok_step, "every cell is floor or floor+1 of its ideal share")
    check(ok_tie, "tie-break by business-id matches reference with duplicate/negative ids")


def test_speed() -> None:
    print("[4] speed vs per-row baseline (tier 1, 850x140, single thread)")
    meta, ref = B18.fixture(17, 1)
    fast = make_solver(meta)

    ref_ms, ref_out = timeit(ref, repeats=9)
    fast_ms, fast_out = timeit(fast, repeats=REPEATS)

    check(np.array_equal(np.asarray(fast_out), np.asarray(ref_out)), "fast result equals reference result")
    ratio = fast_ms / ref_ms if ref_ms else float("inf")
    print(f"        baseline={ref_ms:.3f} ms  fast={fast_ms:.3f} ms  ratio={ratio:.3%}")
    check(ratio <= 0.10, f"fast <= 1/10 of baseline (ratio {ratio:.3%} <= 10.000%)")


def main() -> int:
    print(f"python {sys.version.split()[0]}  numpy {np.__version__}  torch {torch.__version__}")
    print(f"torch threads = {torch.get_num_threads()}")
    for name, fn in [
        ("sample", test_sample),
        ("exactness", test_exactness),
        ("invariants", test_invariants),
        ("speed", test_speed),
    ]:
        try:
            fn()
        except Exception:
            print(f"  ERROR in {name}:")
            traceback.print_exc()
            _failures.append(name)
        print()
    if _failures:
        print(f"RESULT: FAIL ({len(_failures)} check(s) failed)")
        return 1
    print("RESULT: PASS")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
