#!/usr/bin/env python3
"""Local test entry point for AI-20261211-N04 (近似的标记淹没了短语计数).

Run with the pinned interpreter:
    /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro291-350-20261212/runtime/bin/python run_tests.py

Checks:
  1. Public sample (variant 0, seed 17): result count, fingerprint and value preview
     must match question.json exactly.
  2. Correctness against the shipped reference (original/N04.cpp) on the large
     variants (1 and 2) and several seeds, comparing count, fingerprint and every
     result value.
  3. Adversarial fuzz (tests/fuzz.cpp): duplicates, shared prefixes, self-overlap,
     compared with brute-force overlapping search.
  4. Single-thread timing: median-of-medians speedup on the 450k-token workload must
     be >= 15x the on-machine shipped reference. Preparation (automaton build) and
     result assembly are inside the timed region, matching the task rule.

Build flags follow the task: /usr/bin/clang++ -std=c++17 -O2 (single-threaded).
"""

import json
import os
import shutil
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
CLANG = "/usr/bin/clang++"
FLAGS = ["-std=c++17", "-O2"]
SOLUTION = os.path.join(HERE, "N04.cpp")
REFERENCE = os.path.join(HERE, "original", "N04.cpp")
FUZZ = os.path.join(HERE, "tests", "fuzz.cpp")
BUILD = os.path.join(HERE, "build")

SPEEDUP_REQUIRED = 15.0
TIMING_VARIANT = 1  # 450000 tokens x 130 phrases


def compile_bin(src, out):
    cmd = [CLANG] + FLAGS + ["-o", out, src]
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError("compile failed for %s:\n%s\n%s" % (src, r.stdout, r.stderr))
    return out


def run(bin_path, variant, seed, repeats, mode=None):
    cmd = [bin_path, str(variant), str(seed), str(repeats)]
    if mode:
        cmd.append(mode)
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError("%s exited %d:\n%s%s" % (bin_path, r.returncode, r.stdout, r.stderr))
    lines = r.stdout.splitlines()
    head = lines[0].split()
    count, fingerprint, ms = int(head[0]), int(head[1]), float(head[2])
    values = None
    if len(lines) > 1 and lines[1].strip():
        values = [int(x) for x in lines[1].split()]
    return count, fingerprint, ms, values


def median(xs):
    s = sorted(xs)
    n = len(s)
    return s[n // 2] if n % 2 else 0.5 * (s[n // 2 - 1] + s[n // 2])


def main():
    os.makedirs(BUILD, exist_ok=True)
    failures = []
    notes = []

    with open(os.path.join(HERE, "question.json"), encoding="utf-8") as f:
        spec = json.load(f)
    sample = spec["随题样例"]
    sample_fp = int(sample["结果指纹"])

    print("== Building ==")
    sol = compile_bin(SOLUTION, os.path.join(BUILD, "solution"))
    ref = compile_bin(REFERENCE, os.path.join(BUILD, "reference"))
    fuzz = compile_bin(FUZZ, os.path.join(BUILD, "fuzz"))
    print("  solution   : %s  (%s)" % (SOLUTION, " ".join(FLAGS)))
    print("  reference  : %s  (shipped naive baseline)" % REFERENCE)

    # -- 1. Public sample ---------------------------------------------------
    print("\n== 1. Public sample (variant 0, seed 17) ==")
    count, fp, ms, values = run(sol, 0, 17, 3, "values")
    print("  got   count=%d fingerprint=%d" % (count, fp))
    print("  got   preview=%s" % (values,))
    print("  spec  count=%d fingerprint=%d" % (sample["结果项数"], sample_fp))
    print("  spec  preview=%s" % (sample["结果预览"],))
    if count != sample["结果项数"]:
        failures.append("sample result count")
    if fp != sample_fp:
        failures.append("sample fingerprint")
    if values is None or values[: len(sample["结果预览"])] != sample["结果预览"]:
        failures.append("sample value preview")
    if not any("sample" in f for f in failures):
        print("  PASS")

    # -- 2. Correctness vs shipped reference --------------------------------
    print("\n== 2. Correctness vs shipped reference ==")
    cases = [(v, s) for v in (0, 1, 2) for s in (17, 12345, 7, 999, 2024)]
    cases += [(1, 20261211), (2, 20261211)]
    all_ok = True
    for variant, seed in cases:
        rc, rf, _, rv = run(ref, variant, seed, 1, "all")
        sc, sf, _, sv = run(sol, variant, seed, 1, "all")
        ok = (rc, rf, rv) == (sc, sf, sv)
        all_ok &= ok
        status = "ok" if ok else "MISMATCH"
        print("  variant=%d seed=%-9d n=%-3d fp=%-20d values=%s" %
              (variant, seed, sc, sf, "match" if ok else "DIFF"))
        if not ok:
            failures.append("correctness v=%d s=%d" % (variant, seed))
    if all_ok:
        print("  PASS (%d cases)" % len(cases))

    # -- 3. Adversarial fuzz ------------------------------------------------
    print("\n== 3. Adversarial fuzz (duplicates / shared prefix / self-overlap) ==")
    r = subprocess.run([fuzz], capture_output=True, text=True)
    out = r.stdout.strip()
    print("  %s" % out)
    if r.returncode != 0 or not out.startswith("OK "):
        failures.append("fuzz")
    else:
        print("  PASS")

    # -- 4. Single-thread timing --------------------------------------------
    print("\n== 4. Single-thread timing (variant %d: 450000 tokens x 130 phrases) ==" % TIMING_VARIANT)
    try:
        os.system("")  # no-op; placeholder for platforms needing it
    except Exception:
        pass
    rep = 7
    ref_ms, sol_ms = [], []
    # Warm up, then take the median of per-run medians to damp scheduling noise.
    run(ref, TIMING_VARIANT, 17, 3)
    run(sol, TIMING_VARIANT, 17, 3)
    for _ in range(rep):
        ref_ms.append(run(ref, TIMING_VARIANT, 17, 5)[2])
        sol_ms.append(run(sol, TIMING_VARIANT, 17, 5)[2])
    ref_med = median(ref_ms)
    sol_med = median(sol_ms)
    speedup = ref_med / sol_med if sol_med > 0 else float("inf")
    print("  reference median : %.4f ms   (runs: %s)" %
          (ref_med, ", ".join("%.2f" % x for x in sorted(ref_ms))))
    print("  solution  median : %.4f ms   (runs: %s)" %
          (sol_med, ", ".join("%.3f" % x for x in sorted(sol_ms))))
    print("  speedup          : %.1fx  (required >= %.0fx)" % (speedup, SPEEDUP_REQUIRED))
    if speedup >= SPEEDUP_REQUIRED:
        print("  PASS")
    else:
        failures.append("timing %.1fx < %.0fx" % (speedup, SPEEDUP_REQUIRED))

    # -- Summary ------------------------------------------------------------
    print("\n== Summary ==")
    print("  compiler : %s" % subprocess.run([CLANG, "--version"], capture_output=True, text=True).stdout.splitlines()[0])
    print("  flags    : %s  (single-threaded build, no -fopenmp / -pthread)" % " ".join(FLAGS))
    print("  machine  : %s" % (subprocess.run(["uname", "-m"], capture_output=True, text=True).stdout.strip()))
    if failures:
        print("  FAILED: %s" % ", ".join(failures))
        return 1
    print("  ALL CHECKS PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
