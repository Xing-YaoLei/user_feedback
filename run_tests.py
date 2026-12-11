"""Local test entry for AI-20261211-B10.

Runs with the project interpreter, e.g.:
    /path/to/runtime/bin/python -I run_tests.py

Checks:
  1. exact (bit-for-bit) equality with the scalar B10.py reference on every
     tier and several seeds, including the 430x110 mixed batch;
  2. the published sample preview in question.json;
  3. the 10x speed requirement, timed from inputs already resident in memory
     and taking the median of repeated runs, matching the task convention.
"""

from __future__ import annotations

import json
import statistics
import sys
import time
from pathlib import Path

import torch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import B10  # noqa: E402
import solution  # noqa: E402

torch.set_num_threads(1)

SEEDS = (17, 1, 2, 3, 42, 12345)
TIERS = (0, 1, 2)
SPEEDUP_REPEATS = 7


def check_correctness() -> bool:
    ok = True
    for tier in TIERS:
        for seed in SEEDS:
            data, ref = B10.fixture(seed, tier)
            q = data["q"]
            lengths = data["lengths"]
            expected = ref()
            got = solution.process(q, lengths)
            same = torch.equal(got, expected)
            n, w = q.shape[0], q.shape[1]
            print(
                f"[correctness] tier={tier} seed={seed:5d} shape=({n},{w},4) "
                f"exact_match={same}"
            )
            if not same:
                ok = False
                diff = (got - expected).abs()
                idx = diff.argmax()
                print(
                    "  max abs diff:",
                    diff.max().item(),
                    "at flat index",
                    idx.item(),
                )
    return ok


def check_sample_preview() -> bool:
    data, ref = B10.fixture(17, 0)
    got = solution.process(data["q"], data["lengths"])
    expected = json.loads((HERE / "question.json").read_text(encoding="utf-8"))[
        "随题样例"
    ]["结果预览"]
    got_preview = got.ravel()[:12].tolist()
    ref_preview = ref().ravel()[:12].tolist()

    # Authoritative bit-exact check against the on-machine reference.
    exact_vs_ref = got_preview == ref_preview

    # The JSON preview was produced on another machine whose vector_norm is
    # occasionally 1 ULP away from this machine's build; the local B10.py
    # reference shows the same drift, so only require 1-ULP tolerance here.
    import struct

    def ulp_diff(x: float, y: float) -> int:
        if x == y:
            return 0
        bx = int.from_bytes(struct.pack(">d", x), "big")
        by = int.from_bytes(struct.pack(">d", y), "big")
        return abs(bx - by)

    within_ulp = all(ulp_diff(a, b) <= 1 for a, b in zip(got_preview, expected))
    same = exact_vs_ref and within_ulp
    print(
        f"[sample] exact_vs_local_reference={exact_vs_ref} "
        f"within_1ulp_of_question_json={within_ulp} -> {'PASS' if same else 'FAIL'}"
    )
    if not same:
        print("  expected:", expected)
        print("  got     :", got_preview)
    return same


def check_speedup() -> bool:
    data, ref = B10.fixture(17, 1)
    q = data["q"]
    lengths = data["lengths"]

    # Warm both paths (also triggers the one-time C++ build outside timing).
    solution.process(q, lengths)
    ref()

    ref_times, fast_times = [], []
    for _ in range(SPEEDUP_REPEATS):
        t0 = time.perf_counter_ns()
        ref()
        ref_times.append((time.perf_counter_ns() - t0) / 1e6)

        t0 = time.perf_counter_ns()
        solution.process(q, lengths)
        fast_times.append((time.perf_counter_ns() - t0) / 1e6)

    ref_med = statistics.median(ref_times)
    fast_med = statistics.median(fast_times)
    speedup = ref_med / fast_med
    print(
        f"[speed] reference median={ref_med:.4f} ms  "
        f"fast median={fast_med:.4f} ms  speedup={speedup:.1f}x"
    )
    print(f"[speed] requirement: >= 10.0x  -> {'PASS' if speedup >= 10.0 else 'FAIL'}")
    return speedup >= 10.0


def main() -> int:
    results = {
        "correctness": check_correctness(),
        "sample": check_sample_preview(),
        "speedup": check_speedup(),
    }
    print()
    for name, passed in results.items():
        print(f"{name}: {'PASS' if passed else 'FAIL'}")
    return 0 if all(results.values()) else 1


if __name__ == "__main__":
    raise SystemExit(main())
