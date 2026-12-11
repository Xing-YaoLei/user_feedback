#!/usr/bin/env python3
"""Local test entry for AI-20261211-N06.

Builds the reference (N06.cpp) and the optimized solution (solution.cpp) with
the required clang++ -std=c++17 -O2 single-threaded setup, then verifies:

  1. functional identity: result count, fingerprint and full result sequence
     match the reference across variants 0/1/2 and several seeds;
  2. performance: on the 420-node / 16000-op mixed workload (variant 1) the
     median runtime over REPEATS runs is at most 55% of the reference median.

Run with the provided interpreter, e.g.:
  <python> -I run_tests.py
"""
import statistics
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
BUILD = ROOT / "build"
CXX = "/usr/bin/clang++"
FLAGS = ["-std=c++17", "-O2"]
REPEATS = 15
RATIO_LIMIT = 0.55
SEEDS = [1, 7, 17, 42, 99]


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
    count, fingerprint, median_ms = head[0], head[1], float(head[2])
    values = lines[1].split() if len(lines) > 1 else []
    return count, fingerprint, values, median_ms


def main() -> int:
    BUILD.mkdir(exist_ok=True)
    base_bin = BUILD / "baseline"
    sol_bin = BUILD / "solution"
    print("[build] reference N06.cpp")
    compile_one(ROOT / "N06.cpp", base_bin)
    print("[build] solution.cpp")
    compile_one(ROOT / "solution.cpp", sol_bin)

    failures = 0
    print("[check] functional identity (count, fingerprint, all values)")
    for variant in (0, 1, 2):
        for seed in SEEDS:
            ref = run_binary(base_bin, variant, seed, 3)
            got = run_binary(sol_bin, variant, seed, 3)
            if ref[:3] != got[:3]:
                failures += 1
                print(f"  FAIL v={variant} seed={seed}: ref={ref[:2]} "
                      f"got={got[:2]}")
            else:
                print(f"  ok   v={variant} seed={seed:>5} n={got[0]} "
                      f"fp={got[1]}")

    print(f"[perf] variant 1 (420 nodes, 16000 ops), {REPEATS} repeats, "
          f"median, ratio limit {RATIO_LIMIT}")
    ratios = []
    for seed in SEEDS:
        _, _, _, base_ms = run_binary(base_bin, 1, seed, REPEATS, mode="x")
        _, _, _, sol_ms = run_binary(sol_bin, 1, seed, REPEATS, mode="x")
        ratio = sol_ms / base_ms
        ratios.append(ratio)
        verdict = "ok " if ratio <= RATIO_LIMIT else "FAIL"
        print(f"  [{verdict}] seed={seed:>5} base={base_ms:.4f} ms "
              f"sol={sol_ms:.4f} ms ratio={ratio:.4f}")
        if ratio > RATIO_LIMIT:
            failures += 1
    median_ratio = statistics.median(ratios)
    print(f"[perf] median ratio across seeds = {median_ratio:.4f}")

    if failures:
        print(f"RESULT: {failures} failure(s)")
        return 1
    print("RESULT: all checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
