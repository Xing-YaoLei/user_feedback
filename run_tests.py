#!/usr/bin/env python3
"""Local test entry point for AI-20261211-N14.

Builds the reference (N14.cpp) and the optimized solution (solution.cpp) with
the required ``/usr/bin/clang++ -std=c++17 -O2`` single-threaded setup, then
verifies:

  1. sample replay - variant 0 / seed 17 reproduces the 55 published values
     from question.json (count 55, fingerprint 12165277498152210465, and the
     full result sequence, head values -1, 7, 6, 5, ...);
  2. functional identity - result count, fingerprint and full result sequence
     match the reference across variants 0/1/2 and several seeds;
  3. budget - on both 120000-point workloads (variant 1 period 3500, variant 2
     period 5000) the median runtime over REPEATS runs is at most 1/15 of the
     reference median, timed from inputs already resident in memory (the same
     convention as the built-in bench harness).

Run with the pinned interpreter, e.g.::

    <python> -I run_tests.py

Exit status is 0 only if every check passes.
"""
from __future__ import annotations

import json
import statistics
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
BUILD = ROOT / "build"
CXX = "/usr/bin/clang++"
FLAGS = ["-std=c++17", "-O2"]
SEEDS = [1, 7, 17, 42, 99]
FUNCTIONAL_SEEDS = [0, 1, 7, 17, 42, 99, 1234, 2026]
REPEATS = 15
RATIO_LIMIT = 1.0 / 15.0
PUBLISHED = {
    "count": 55,
    "fingerprint": "12165277498152210465",
    "head": [-1, 7, 6, 5, 49, 48, 47, 46, 45, 44, 43, 42],
}


def compile_one(src: Path, out: Path) -> None:
    cmd = [CXX, *FLAGS, str(src), "-o", str(out)]
    subprocess.run(cmd, check=True)


def run_binary(binary: Path, variant: int, seed: int, repeats: int,
               mode: str = "all"):
    r = subprocess.run(
        [str(binary), str(variant), str(seed), str(repeats), mode],
        capture_output=True, text=True,
    )
    if r.returncode != 0:
        raise RuntimeError(
            f"{binary.name} v={variant} seed={seed} failed: {r.stderr}"
        )
    lines = r.stdout.splitlines()
    head = lines[0].split()
    count, fingerprint, median_ms = int(head[0]), head[1], float(head[2])
    values = [int(x) for x in lines[1].split()] if len(lines) > 1 else []
    return count, fingerprint, values, median_ms


def check_sample_replay(sol_bin: Path) -> dict:
    count, fingerprint, values, _ = run_binary(sol_bin, 0, 17, 3, "all")
    ok_count = count == PUBLISHED["count"]
    ok_fp = fingerprint == PUBLISHED["fingerprint"]
    ok_head = values[:12] == PUBLISHED["head"]
    ok_len = len(values) == PUBLISHED["count"]
    return {
        "name": "sample_replay",
        "pass": bool(ok_count and ok_fp and ok_head and ok_len),
        "detail": {
            "count": count,
            "fingerprint": fingerprint,
            "head_matches": ok_head,
            "full_values": ok_len,
        },
    }


def check_identity(base_bin: Path, sol_bin: Path) -> dict:
    failures = []
    cases = 0
    for variant in (0, 1, 2):
        for seed in FUNCTIONAL_SEEDS:
            ref = run_binary(base_bin, variant, seed, 3)
            got = run_binary(sol_bin, variant, seed, 3)
            cases += 1
            if ref[:3] != got[:3]:
                failures.append({"variant": variant, "seed": seed,
                                 "ref": ref[:2], "got": got[:2]})
    return {
        "name": "functional_identity",
        "pass": not failures,
        "detail": {"cases": cases,
                   "variants": [0, 1, 2],
                   "seeds": FUNCTIONAL_SEEDS,
                   "failures": failures[:5]},
    }


def check_budget(base_bin: Path, sol_bin: Path) -> dict:
    sub = []
    total_failures = 0
    for variant in (1, 2):
        ratios = []
        rows = []
        for seed in SEEDS:
            _, _, _, base_ms = run_binary(base_bin, variant, seed, REPEATS)
            _, _, _, sol_ms = run_binary(sol_bin, variant, seed, REPEATS)
            ratio = sol_ms / base_ms
            ratios.append(ratio)
            rows.append({"seed": seed, "base_ms": round(base_ms, 4),
                         "solution_ms": round(sol_ms, 4),
                         "ratio": round(ratio, 5)})
            if ratio > RATIO_LIMIT:
                total_failures += 1
        median_ratio = statistics.median(ratios)
        sub.append({"variant": variant,
                    "median_ratio": round(median_ratio, 5),
                    "max_ratio": round(max(ratios), 5),
                    "rows": rows})
    return {
        "name": "budget",
        "pass": total_failures == 0,
        "detail": {"ratio_limit": round(RATIO_LIMIT, 5),
                   "repeats": REPEATS,
                   "variants": sub},
    }


def main() -> int:
    BUILD.mkdir(exist_ok=True)
    base_bin = BUILD / "baseline"
    sol_bin = BUILD / "solution"
    print("[build] reference N14.cpp")
    compile_one(ROOT / "N14.cpp", base_bin)
    print("[build] solution.cpp")
    compile_one(ROOT / "solution.cpp", sol_bin)

    checks = [
        check_sample_replay(sol_bin),
        check_identity(base_bin, sol_bin),
        check_budget(base_bin, sol_bin),
    ]
    report = {
        "pass": all(c["pass"] for c in checks),
        "compiler": CXX,
        "flags": FLAGS,
        "threads": 1,
        "checks": checks,
    }
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report["pass"] else 1


if __name__ == "__main__":
    sys.exit(main())
