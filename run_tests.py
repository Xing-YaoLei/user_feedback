#!/usr/bin/env python3
"""Local test entry point for AI-20261211-B12.

Checks the three things the task statement actually constrains:

1. **Exact scores** -- every integer must match the per-row reference from
   ``B12.py`` (the fixture's own ``ref`` closure), on the public sample tier
   and on the graded 240x35 tier, plus a sweep over many seeds and a set of
   hand-written edge cases (empty sequences, identical tokens, all-max lengths).
2. **Per-allocation memory** -- with ``torch.profiler`` CPU ``profile_memory``
   the largest single-event ``self_cpu_memory_usage`` across the whole call
   must stay at or below 128 KiB, measured from input preparation to output.
3. **Speed** -- reported against the per-row reference for context.

Run with the pinned interpreter::

    /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro291-350-20261212/runtime/bin/python run_tests.py
"""

from __future__ import annotations

import argparse
import json
import statistics
import sys
import time

import torch

import B12
import solution

torch.set_num_threads(1)

MEMORY_LIMIT_BYTES = 128 * 1024
SAMPLE_SEED = 17
SAMPLE_EXPECTED = [16.0, 16.0, 18.0, 4.0, 16.0, 22.0]


def brute_row(x, y, c, d, p, q):
    """Deliberately independent O(p*q) reference for a single row."""
    prev = [j * c for j in range(q + 1)]
    for i in range(1, p + 1):
        cur = [i * d]
        for j in range(1, q + 1):
            sub = 0 if x[i - 1] == y[j - 1] else 2
            cur.append(min(prev[j] + d, cur[j - 1] + c, prev[j - 1] + sub))
        prev = cur
    return prev[q]


def check_sample():
    """The published sample: 6 scores, compared against the stated preview."""
    batch, reference = B12.fixture(SAMPLE_SEED, 0)
    got = solution.align_costs_from_batch(batch)
    expected = reference()
    ok = torch.equal(got, expected) and got.tolist() == [int(v) for v in SAMPLE_EXPECTED]
    return {
        "name": "sample scores match published preview",
        "ok": ok,
        "detail": {
            "got": got.tolist(),
            "reference": expected.tolist(),
            "published": SAMPLE_EXPECTED,
            "dtype": str(got.dtype),
            "shape": list(got.shape),
        },
    }


def check_graded_tier():
    """The 240x35 graded tier against the fixture's own per-row reference."""
    batch, reference = B12.fixture(SAMPLE_SEED, 1)
    got = solution.align_costs_from_batch(batch)
    expected = reference()
    mismatched = (got != expected).nonzero().flatten().tolist()
    return {
        "name": "graded 240x35 tier matches reference on every row",
        "ok": not mismatched,
        "detail": {
            "n": int(got.numel()),
            "mismatched_rows": mismatched[:10],
            "n_mismatched": len(mismatched),
            "dtype": str(got.dtype),
        },
    }


def check_seed_sweep(n_seeds=60):
    """Many seeds, both tiers, against the fixture reference."""
    bad = []
    runs = 0
    for seed in range(n_seeds):
        for tier in (0, 1):
            batch, reference = B12.fixture(seed, tier)
            got = solution.align_costs_from_batch(batch)
            expected = reference()
            runs += 1
            if not torch.equal(got, expected):
                bad.append({"seed": seed, "tier": tier})
    return {
        "name": "seed sweep (both tiers) matches reference",
        "ok": not bad,
        "detail": {"batches": runs, "failures": bad[:10], "n_failures": len(bad)},
    }


def check_independent_bruteforce():
    """Cross-check against a separately written DP on a couple of batches."""
    failures = []
    for seed in (0, 3, 17, 99):
        batch, _ = B12.fixture(seed, 1)
        got = solution.align_costs_from_batch(batch)
        for r in range(batch["a"].shape[0]):
            p, q = int(batch["A"][r]), int(batch["B"][r])
            want = brute_row(
                batch["a"][r].tolist(), batch["b"][r].tolist(),
                int(batch["insert"][r]), int(batch["drop"][r]), p, q,
            )
            if int(got[r]) != want:
                failures.append({"seed": seed, "row": r, "got": int(got[r]), "want": want})
    return {
        "name": "independent brute-force cross-check",
        "ok": not failures,
        "detail": {"failures": failures[:10], "n_failures": len(failures)},
    }


def check_edge_cases():
    """Empty sequences, identical tokens, and every row at max length."""
    i64 = torch.int64
    cases = {
        "n=1 T=1": (
            torch.tensor([[0]]), torch.tensor([[1]]),
            torch.tensor([1]), torch.tensor([1]),
            torch.tensor([3]), torch.tensor([2]),
        ),
        "all rows empty": (
            torch.zeros(4, 3, dtype=i64), torch.zeros(4, 3, dtype=i64),
            torch.zeros(4, dtype=i64), torch.zeros(4, dtype=i64),
            torch.tensor([1, 2, 3, 4]), torch.tensor([4, 3, 2, 1]),
        ),
        "identical tokens": (
            torch.ones(3, 4, dtype=i64), torch.ones(3, 4, dtype=i64),
            torch.tensor([4, 2, 0]), torch.tensor([4, 2, 0]),
            torch.tensor([2, 2, 2]), torch.tensor([3, 3, 3]),
        ),
        "all rows at max length": (
            torch.randint(0, 2, (5, 5)), torch.randint(0, 2, (5, 5)),
            torch.full((5,), 5), torch.full((5,), 5),
            torch.tensor([1, 2, 3, 4, 1]), torch.tensor([4, 3, 2, 1, 4]),
        ),
        "p=0 mixed with p>0": (
            torch.tensor([[0, 1, 0], [1, 1, 1]]), torch.tensor([[1, 0, 1], [0, 0, 0]]),
            torch.tensor([0, 3]), torch.tensor([2, 1]),
            torch.tensor([2, 3]), torch.tensor([1, 4]),
        ),
    }
    results = {}
    all_ok = True
    for tag, (a, b, A, B, ins, drp) in cases.items():
        got = solution.align_costs(a, b, A, B, ins, drp)
        want = torch.tensor(
            [brute_row(a[r].tolist(), b[r].tolist(), int(ins[r]), int(drp[r]),
                       int(A[r]), int(B[r])) for r in range(a.shape[0])],
            dtype=i64,
        )
        ok = torch.equal(got, want) and got.dtype == i64 and tuple(got.shape) == (a.shape[0],)
        results[tag] = {"ok": ok, "got": got.tolist(), "want": want.tolist()}
        all_ok &= ok
    return {"name": "edge cases", "ok": all_ok, "detail": results}


def check_empty_batch():
    """A zero-row batch must return an empty int64 tensor, not crash."""
    a = torch.zeros(0, 4, dtype=torch.int64)
    got = solution.align_costs(
        a, a.clone(), torch.zeros(0, dtype=torch.int64), torch.zeros(0, dtype=torch.int64),
        torch.zeros(0, dtype=torch.int64), torch.zeros(0, dtype=torch.int64),
    )
    ok = got.dtype == torch.int64 and tuple(got.shape) == (0,)
    return {"name": "empty batch (n=0)", "ok": ok, "detail": {"shape": list(got.shape)}}


def measure_memory(batch, trials=7):
    """Peak single-event self_cpu_memory_usage, in bytes, and its op name."""
    args = (batch["a"], batch["b"], batch["A"], batch["B"], batch["insert"], batch["drop"])
    solution.align_costs(*args)  # warm allocator / caches before measuring
    peaks = []
    for _ in range(trials):
        with torch.profiler.profile(
            activities=[torch.profiler.ProfilerActivity.CPU], profile_memory=True
        ) as prof:
            solution.align_costs(*args)
        worst = max(prof.events(), key=lambda e: e.self_cpu_memory_usage)
        peaks.append((int(worst.self_cpu_memory_usage), worst.name))
    return peaks


def check_memory(trials=7):
    """Largest single temporary allocation across the whole call."""
    batch, _ = B12.fixture(SAMPLE_SEED, 1)
    peaks = measure_memory(batch, trials)
    worst_bytes, worst_op = max(peaks)
    return {
        "name": "peak single-event allocation under 128 KiB",
        "ok": worst_bytes <= MEMORY_LIMIT_BYTES,
        "detail": {
            "worst_bytes": worst_bytes,
            "worst_op": worst_op,
            "limit_bytes": MEMORY_LIMIT_BYTES,
            "headroom_x": round(MEMORY_LIMIT_BYTES / worst_bytes, 2) if worst_bytes else None,
            "per_trial": [b for b, _ in peaks],
            "graded_batch_bytes_per_row_buffer": 240 * 36 * 4,
        },
    }


def check_timing(repeats=15):
    """Wall-clock of the solution vs the per-row reference, for context only."""
    batch, reference = B12.fixture(SAMPLE_SEED, 1)
    args = (batch["a"], batch["b"], batch["A"], batch["B"], batch["insert"], batch["drop"])
    solution.align_costs(*args)

    def timed(fn):
        samples = []
        for _ in range(repeats):
            t0 = time.perf_counter()
            fn()
            samples.append((time.perf_counter() - t0) * 1e3)
        return statistics.median(samples)

    ours = timed(lambda: solution.align_costs(*args))
    theirs = timed(reference)
    return {
        "name": "timing (informational)",
        "ok": True,
        "detail": {
            "solution_ms_median": round(ours, 3),
            "reference_ms_median": round(theirs, 3),
            "repeats": repeats,
            "threads": torch.get_num_threads(),
        },
    }


def check_input_validation():
    """Malformed inputs are rejected with a clear error rather than silently wrong."""
    a = torch.zeros(3, 4, dtype=torch.int64)
    good = torch.zeros(3, dtype=torch.int64)
    checks = []

    def expect_error(tag, **override):
        kw = {"a": a, "b": a.clone(), "A": good, "B": good, "insert": good, "drop": good}
        kw.update(override)
        try:
            solution.align_costs(**kw)
        except (ValueError, RuntimeError):
            checks.append({"case": tag, "ok": True})
        else:
            checks.append({"case": tag, "ok": False})

    expect_error("1-D tokens", a=torch.zeros(3, dtype=torch.int64))
    expect_error("mismatched token shapes", b=torch.zeros(3, 5, dtype=torch.int64))
    expect_error("length vector wrong size", A=torch.zeros(4, dtype=torch.int64))
    ok = all(c["ok"] for c in checks)
    return {"name": "input validation", "ok": ok, "detail": checks}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--json", action="store_true", help="emit machine-readable results")
    parser.add_argument("--seeds", type=int, default=60)
    args = parser.parse_args()

    checks = [
        check_sample(),
        check_graded_tier(),
        check_seed_sweep(args.seeds),
        check_independent_bruteforce(),
        check_edge_cases(),
        check_empty_batch(),
        check_input_validation(),
        check_memory(),
        check_timing(),
    ]

    passed = sum(1 for c in checks if c["ok"])
    if args.json:
        print(json.dumps({"passed": passed, "total": len(checks), "checks": checks},
                         ensure_ascii=False, indent=2))
    else:
        for c in checks:
            mark = "PASS" if c["ok"] else "FAIL"
            print(f"[{mark}] {c['name']}")
            print(f"       {json.dumps(c['detail'], ensure_ascii=False)}")
        print()
        print(f"{passed}/{len(checks)} checks passed")
        mem = next(c for c in checks if c["name"].startswith("peak single-event"))
        print(f"peak temporary allocation: {mem['detail']['worst_bytes']} B "
              f"of {MEMORY_LIMIT_BYTES} B limit "
              f"({mem['detail']['headroom_x']}x headroom)")
    return 0 if passed == len(checks) else 1


if __name__ == "__main__":
    sys.exit(main())
