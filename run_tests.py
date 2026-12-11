#!/usr/bin/env python3
"""Local test entry point for AI-20261211-N22
("超出间隔的上一条不能再延续趋势").

Requirement baseline (User Prompt, verbatim intent):
  * every observation gets the length of the longest strictly rising chain
    ending at it;
  * consecutive chain entries may be at most `width` positions apart;
  * skipping intermediate observations is legal;
  * equal readings never connect (strictly rising only);
  * 54,000 observations with long plateaus and a large window must stay
    point-for-point exact, and a full batch must run in under one tenth of the
    same-machine reference time.

Checks, all in the fixed single-threaded environment:
  1. sample_replay  - kind 0 / seed 17 reproduces the published 70-item result
                      (size, fingerprint and the 12-value preview).
  2. cross_check    - reference N22.cpp vs the optimized routine, exact
                      size/fingerprint over kinds 0/1/2 and many seeds, plus
                      full 54,000-value equality on several seeds.
  3. brute_force    - optimized routine vs an independent O(n*width) Python
                      specification on special/adversarial/random small inputs
                      across widths 0,1,2,5,>=n (plateaus, all-equal,
                      negatives, monotone runs).
  4. large_independent - at the full 54,000 points, the optimized routine vs a
                      structurally different verifier (one monotone deque per
                      reading value, scanning lower values) over widths
                      0..200000, including long plateaus, all-equal, strictly
                      monotone and sawtooth inputs; this covers windows far
                      larger than the reference can brute-force.
  5. budget         - median wall time (inputs already resident in memory;
                      preparation and result assembly included) of the
                      optimized path vs the reference on both 54,000-point
                      variants; must be <= 1/10 of the reference.

Run with the pinned interpreter:
  /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro291-350-20261212/runtime/bin/python -I run_tests.py

Exit status 0 only if every check passes.
"""

from __future__ import annotations

import argparse
import json
import os
import random
import statistics
import subprocess
import sys
import tempfile

CLANG = "/usr/bin/clang++"
CXXFLAGS = ["-std=c++17", "-O2"]
HERE = os.path.dirname(os.path.abspath(__file__))

SAMPLE_SIZE = 70
SAMPLE_FINGERPRINT = 8446609438046350599
SAMPLE_PREVIEW = [1, 1, 1, 1, 1, 1, 1, 1, 2, 3, 2, 4]
BUDGET_RATIO = 0.1


def build(src, out):
    subprocess.run([CLANG] + CXXFLAGS + ["-o", out, src], check=True, cwd=HERE)
    return out


def run(binary, args):
    r = subprocess.run([binary] + [str(a) for a in args],
                       capture_output=True, text=True, check=True)
    lines = r.stdout.strip().splitlines()
    head = lines[0].split()
    vals = [int(x) for x in lines[1].split()] if len(lines) > 1 else []
    return {
        "size": int(head[0]),
        "fingerprint": int(head[1]),
        "times": [float(x) for x in head[2:]],
        "values": vals,
    }


def fingerprint(values):
    """Same 64-bit hash as bench() in N22.cpp."""
    fp = 0x1F123BB5
    M = (1 << 64) - 1
    for v in values:
        fp ^= (v + 0x9E3779B97F4A7C15 + ((fp << 6) & M) + (fp >> 2)) & M
        fp &= M
    return fp


def naive_rising_chains(values, width):
    """Independent O(n*width) specification, written from the prompt text."""
    n = len(values)
    best = [1] * n
    for i in range(n):
        low = max(0, i - width)
        b = 1
        for j in range(low, i):
            if values[j] < values[i] and best[j] + 1 > b:
                b = best[j] + 1
        best[i] = b
    return best


def make_probe(tmp):
    src = os.path.join(tmp, "probe.cpp")
    with open(src, "w") as f:
        f.write(
            '#include "n22_fast.hpp"\n'
            "#include <cstdio>\n"
            "#include <cstdlib>\n"
            "#include <vector>\n"
            "int main(int argc,char**argv){\n"
            "  int w=std::atoi(argv[1]);\n"
            "  std::vector<int> v;\n"
            "  int x;\n"
            "  while(std::scanf(\"%d\",&x)==1) v.push_back(x);\n"
            "  auto o=n22::rising_chain_lengths(v,w);\n"
            "  for(auto t:o) std::printf(\"%d \",t);\n"
            "  std::printf(\"\\n\");\n"
            "  return 0;\n"
            "}\n")
    exe = os.path.join(tmp, "probe")
    subprocess.run([CLANG] + CXXFLAGS + ["-I", HERE, "-o", exe, src],
                   check=True, cwd=HERE)
    return exe


def probe_run(exe, values, width):
    inp = " ".join(map(str, values)) + "\n"
    r = subprocess.run([exe, str(width)], input=inp,
                       capture_output=True, text=True, check=True)
    return [int(x) for x in r.stdout.split()]


def check_sample_replay(fast):
    s = run(fast, [0, 17, 5, "values"])
    ok = (s["size"] == SAMPLE_SIZE
          and s["fingerprint"] == SAMPLE_FINGERPRINT
          and s["values"][:12] == SAMPLE_PREVIEW)
    return {
        "name": "sample_replay",
        "pass": bool(ok),
        "detail": {
            "size": s["size"],
            "fingerprint": s["fingerprint"],
            "expected_size": SAMPLE_SIZE,
            "expected_fingerprint": SAMPLE_FINGERPRINT,
            "preview": s["values"][:12],
            "preview_matches": s["values"][:12] == SAMPLE_PREVIEW,
        },
    }


def check_cross_check(ref, fast, seeds):
    failures = []
    fp_cases = 0
    full_cases = 0
    # Full-value equality is cheap on the 70-point sample for every seed; on the
    # 54,000-point variants we do it on a few seeds and use fingerprints for the
    # rest (the fingerprint folds every value into a 64-bit hash).
    for kind in (0, 1, 2):
        for seed in seeds:
            r = run(ref, [kind, seed, 1])
            f = run(fast, [kind, seed, 1])
            fp_cases += 1
            if (r["size"], r["fingerprint"]) != (f["size"], f["fingerprint"]):
                failures.append({"kind": kind, "seed": seed,
                                 "ref_fp": r["fingerprint"],
                                 "fast_fp": f["fingerprint"]})
            if kind == 0 or seed in (17, seeds[-1]):
                ra = run(ref, [kind, seed, 1, "all"])
                fa = run(fast, [kind, seed, 1, "all"])
                full_cases += 1
                if ra["values"] != fa["values"]:
                    diff = next((i for i, (a, b) in
                                 enumerate(zip(ra["values"], fa["values"])) if a != b),
                                None)
                    failures.append({"kind": kind, "seed": seed,
                                     "full_value_mismatch_at": diff})
    return {
        "name": "cross_check",
        "pass": not failures,
        "detail": {"fingerprint_cases": fp_cases,
                   "full_54000_cases": full_cases,
                   "failures": failures[:5]},
    }


def check_brute_force(probe):
    rng = random.Random(20261212)
    failures = []
    cases = 0

    special = [
        [],
        [0],
        [5],
        [0, 0, 0, 0, 0],
        [7, 7, 7],
        [1, 1, 2, 2, 1, 2],
        [5, 4, 3, 2, 1],
        [1, 2, 3, 4, 5],
        [-5, -4, -3, -2, -1],
        [-1, -2, -3, -4, -5],
        [0, -1, 0, -1, 0, -1],
        [7, 7, -7, -7, 7, -7, 0, 0],
        [0, 0, 1, 0, 0, 2, 0, 0, 3],           # plateau + sparse rises
        [3, 0, 0, 0, 0, 4, 0, 0, 0, 0, 5],
    ]
    widths = [0, 1, 2, 3, 5, 8, 13, 1000]

    def check(values, width):
        nonlocal cases
        cases += 1
        got = probe_run(probe, values, width) if values else []
        want = naive_rising_chains(values, width)
        if got != want:
            failures.append({"values": values, "width": width,
                             "got": got, "want": want})

    for data in special:
        for w in widths:
            check(data, w)

    for _ in range(120):
        n = rng.choice([0, 1, 2, 3, 4, 5, 8, 13, 21, 34, 55, 89])
        span = rng.choice([1, 2, 3, 5, 9, 17, 40])
        data = [rng.randrange(-span // 2 - 1, span - span // 2) for _ in range(n)]
        if n >= 4:
            # Long plateau like the real generator (i % 23 < 8 -> 0).
            for i in range(0, n, 3):
                data[i] = 0
        w = rng.choice([0, 1, 2, 3, 5, 8, 13, 21, n, n + 5])
        check(data, w)

    # Medium inputs that stress window expiry and deque ordering.
    for _ in range(12):
        n = rng.choice([300, 700, 1500])
        span = rng.choice([5, 50, 500])
        data = [rng.randrange(0, span) for _ in range(n)]
        for i in range(0, n, 7):
            data[i] = 0
        w = rng.choice([1, 2, 17, 100, n // 2, n, 3 * n])
        check(data, w)

    return {
        "name": "brute_force",
        "pass": not failures,
        "detail": {"cases": cases, "failures": failures[:3]},
    }


def check_large_independent(tmp):
    """Full-size check against a structurally different verifier.

    verify/xcheck_large.cpp keeps one monotone deque per distinct reading and
    scans the strictly lower values for each point. It is a different algorithm
    from the rank-segment-tree routine, and its cost does not depend on `width`,
    so it can confirm windows far larger than the O(n*width) reference.
    """
    exe = os.path.join(tmp, "xcheck_large")
    subprocess.run([CLANG] + CXXFLAGS + ["-I", HERE, "-o", exe,
                                         os.path.join(HERE, "verify", "xcheck_large.cpp")],
                   check=True, cwd=HERE)
    r = subprocess.run([exe], capture_output=True, text=True)
    lines = r.stdout.strip().splitlines()
    ok = r.returncode == 0 and lines and lines[-1] == "OK"
    return {
        "name": "large_independent",
        "pass": bool(ok),
        "detail": {
            "returncode": r.returncode,
            "summary": lines[-1] if lines else "",
            "coverage": "n=54000 x widths {0,1,2,21,6100,15500,54000,200000} "
                        "x {bands 511+plateau, bands 64+plateau, all-equal, "
                        "strictly increasing, strictly decreasing, sawtooth}",
        },
    }


def median_ms(binary, args, repeats):
    samples = []
    for _ in range(repeats):
        samples.append(run(binary, args)["times"][0])
    return statistics.median(samples)


def check_budget(ref, fast, repeats):
    # The reference costs ~0.3 s (kind 1) and ~0.7 s (kind 2) per run, so it gets
    # fewer internal repeats than the optimized path; both are medians.
    detail = {}
    ok = True
    for kind in (1, 2):
        r_ms = median_ms(ref, [kind, 17, 3], repeats)
        f_ms = median_ms(fast, [kind, 17, 5], repeats)
        ratio = f_ms / r_ms if r_ms else float("inf")
        detail["kind_%d" % kind] = {
            "reference_median_ms": round(r_ms, 4),
            "optimized_median_ms": round(f_ms, 4),
            "ratio": round(ratio, 5),
            "speedup": round(1.0 / ratio, 1) if ratio else None,
        }
        ok = ok and ratio <= BUDGET_RATIO
    detail["budget_ratio"] = BUDGET_RATIO
    detail["widths"] = {"kind_1": 6100, "kind_2": 15500, "n": 54000}
    return {"name": "budget", "pass": bool(ok), "detail": detail}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--timing-repeats", type=int, default=7)
    ap.add_argument("--seeds", type=int, default=10)
    args = ap.parse_args()

    tmp = tempfile.mkdtemp(prefix="n22test_")
    ref = build(os.path.join(HERE, "N22.cpp"), os.path.join(tmp, "ref"))
    fast = build(os.path.join(HERE, "main_fast.cpp"), os.path.join(tmp, "fast"))
    probe = make_probe(tmp)

    seeds = [17] + [s for s in range(1, args.seeds + 1) if s != 17]
    checks = [
        check_sample_replay(fast),
        check_cross_check(ref, fast, seeds),
        check_brute_force(probe),
        check_large_independent(tmp),
        check_budget(ref, fast, args.timing_repeats),
    ]
    report = {
        "pass": all(c["pass"] for c in checks),
        "compiler": CLANG,
        "cxxflags": CXXFLAGS,
        "threads": 1,
        "checks": checks,
    }
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report["pass"] else 1


if __name__ == "__main__":
    sys.exit(main())
