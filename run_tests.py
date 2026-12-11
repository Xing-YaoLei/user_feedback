#!/usr/bin/env python3
"""Local test entry point for AI-20261211-N28 ("两个候选位置报了相同传播代价").

Run with the pinned interpreter:

    /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro291-350-20261212/runtime/bin/python -I run_tests.py

What is checked:

1. Sample replay  - variant 0 / seed 17 reproduces the 96 published items from
                    question.json: count, fingerprint and the 12-value preview.
2. Full agreement - reference N28.cpp and the optimized main_fast.cpp emit the
                    identical value sequence (count + fingerprint + every value)
                    for variants 0/1/2 over several seeds.
3. Brute force    - an independent O(n^2) Python oracle, written straight from
                    the User Prompt, is compared element by element against the
                    optimized solver on random and adversarial inputs.  The
                    adversarial set deliberately creates exact ties (all-equal
                    costs, symmetric pairs straddling a midpoint, duplicate
                    runs) to pin down the "smaller station index wins" rule and
                    the "invalid stations are never chosen" rule.
4. Budget         - medians of the two binaries on the 15500-point axis, timed
                    from inputs already resident in memory; the optimized median
                    must be <= 1/20 of the reference median.

Exit status is 0 only if every check passes.
"""

from __future__ import annotations

import argparse
import json
import os
import statistics
import subprocess
import sys
import tempfile

CLANG = "/usr/bin/clang++"
CXXFLAGS = ["-std=c++17", "-O2"]
HERE = os.path.dirname(os.path.abspath(__file__))

SAMPLE_SIZE = 96
SAMPLE_FINGERPRINT = 14425762099890335918
SAMPLE_PREVIEW = [-520, 5, -529, 5, -536, 5, -541, 5, -566, 27, -611, 27]

BUDGET_RATIO = 1.0 / 20.0
MASK = (1 << 64) - 1
# Value the reference emits when no station is usable: it seeds the running
# minimum with std::numeric_limits<i64>::max() and never improves it.
NONE_VALUE = (1 << 63) - 1


def fingerprint(values):
    """64-bit hash identical to bench() in N28.cpp / main_fast.cpp."""
    fp = 0x1F123BB5
    for v in values:
        fp ^= (v + 0x9E3779B97F4A7C15 + ((fp << 6) & MASK) + (fp >> 2)) & MASK
        fp &= MASK
    return fp


def build(src, out):
    subprocess.run([CLANG] + CXXFLAGS + ["-o", out, src], check=True, cwd=HERE)
    return out


def run(binary, args):
    r = subprocess.run([binary] + [str(a) for a in args],
                       capture_output=True, text=True, check=True)
    lines = r.stdout.strip().splitlines()
    head = lines[0].split()
    vals = []
    if len(lines) > 1:
        vals = [int(x) for x in lines[1].split()]
    return {
        "size": int(head[0]),
        "fingerprint": int(head[1]),
        "times": [float(x) for x in head[2:]],
        "values": vals,
    }


# --------------------------------------------------------------------------
# Independent oracle: literal transcription of the User Prompt.
# --------------------------------------------------------------------------
def oracle(costs, valid):
    """For each i return (min cost, chosen site) over usable sites only.

    Cost is costs[j] + (i - j)^2; on a tie the smaller site index wins.
    Returns the flat interleaved [value, site, value, site, ...] sequence,
    with value/site = (i64 max, -1) when no site is usable -- exactly what the
    reference emits, since it seeds the minimum with i64 max and never updates.
    """
    n = len(costs)
    usable = [j for j in range(n) if valid[j]]
    flat = []
    for i in range(n):
        if not usable:
            flat.extend([NONE_VALUE, -1])
            continue
        best_val = None
        best_site = -1
        for j in usable:                       # ascending j => smaller index wins
            score = costs[j] + (i - j) ** 2
            if best_val is None or score < best_val:
                best_val = score
                best_site = j
        flat.extend([best_val, best_site])
    return flat


# --------------------------------------------------------------------------
# Probe: drive n28::solve on literal arrays.
# --------------------------------------------------------------------------
def make_probe(tmp, name, costs, valid):
    src = os.path.join(tmp, name + ".cpp")
    with open(src, "w") as f:
        f.write('#include "n28_fast.hpp"\n#include <cstdio>\nint main(){\n')
        f.write("  VL costs={%s};\n" % ",".join(str(c) for c in costs))
        f.write("  VI valid={%s};\n" % ",".join(str(v) for v in valid))
        f.write("  auto o=n28::solve(costs,valid);\n"
                '  for(std::size_t k=0;k<o.size();k+=2)'
                '    printf("%lld %lld\\n",(long long)static_cast<i64>(o[k]),'
                '(long long)static_cast<i64>(o[k+1]));\n'
                "  return 0;}\n")
    exe = os.path.join(tmp, name)
    subprocess.run([CLANG] + CXXFLAGS + ["-I", HERE, "-o", exe, src],
                   check=True, cwd=HERE)
    r = subprocess.run([exe], capture_output=True, text=True, check=True)
    flat = []
    for line in r.stdout.splitlines():
        v, s = line.split()
        flat.extend([int(v), int(s)])
    return flat


def check_sample(fast, ref):
    s = run(fast, [0, 17, 5, "values"])
    ok_size = s["size"] == SAMPLE_SIZE
    ok_fp = s["fingerprint"] == SAMPLE_FINGERPRINT
    ok_prev = s["values"][:12] == SAMPLE_PREVIEW
    sr = run(ref, [0, 17, 5, "values"])
    ok_ref = (sr["size"] == s["size"] and sr["fingerprint"] == s["fingerprint"]
              and sr["values"] == s["values"])
    return {
        "name": "sample_replay",
        "pass": bool(ok_size and ok_fp and ok_prev and ok_ref),
        "detail": {"size": s["size"], "fingerprint": s["fingerprint"],
                   "size_ok": ok_size, "fingerprint_ok": ok_fp,
                   "preview_ok": ok_prev, "matches_reference": ok_ref},
    }


def check_full_agreement(fast, ref, seeds):
    failures = []
    cases = 0
    for kind in (0, 1, 2):
        for seed in seeds:
            r = run(ref, [kind, seed, 2, "all"])
            f = run(fast, [kind, seed, 2, "all"])
            cases += 1
            if (r["size"] != f["size"]
                    or r["fingerprint"] != f["fingerprint"]
                    or r["values"] != f["values"]):
                failures.append({"kind": kind, "seed": seed,
                                 "ref_fp": r["fingerprint"],
                                 "fast_fp": f["fingerprint"],
                                 "size_eq": r["size"] == f["size"],
                                 "values_eq": r["values"] == f["values"]})
    return {
        "name": "full_agreement",
        "pass": not failures,
        "detail": {"cases": cases, "failures": failures[:5]},
    }


def check_brute_force(tmp):
    """Compare n28::solve to the independent oracle on tricky inputs."""
    failures = []

    def cmp(label, costs, valid):
        got = make_probe(tmp, "probe", costs, valid)
        want = oracle(costs, valid)
        if got != want:
            first = next((k for k in range(len(want)) if got[k] != want[k]),
                         None)
            failures.append({"case": label, "n": len(costs),
                             "at": first,
                             "got": got[first:first + 4] if first is not None else None,
                             "want": want[first:first + 4] if first is not None else None})
            return False
        return True

    cases = 0
    # -- hand-built adversarial inputs -------------------------------------
    specials = [
        # (costs, valid)
        ([], []),
        ([0], [1]),
        ([7], [0]),                                     # only station invalid
        ([0, 0, 0, 0, 0], [1, 1, 1, 1, 1]),             # all-equal costs: pure ties
        ([0, 0, 0, 0, 0], [1, 0, 1, 0, 1]),             # gaps, still tied
        ([0, 5, 0], [1, 1, 1]),                         # symmetric => tie at 1
        ([0, 9, 0], [1, 1, 1]),                         # tie straddles midpoint
        ([0, 0, 0], [1, 1, 1]),                         # tie exactly at midpoint
        ([10, 10], [1, 1]),                             # exact tie, 2 stations
        ([-3, -3, -3, -3, -3, -3, -3], [1] * 7),        # all equal, longer
        ([0, -1, 0, -1, 0, -1, 0], [1] * 7),            # alternating dips
        ([0, 100, 0, 100, 0], [1, 1, 1, 1, 1]),         # tall barriers
        ([5, 4, 3, 2, 1], [1, 1, 1, 1, 1]),             # strictly decreasing
        ([1, 2, 3, 4, 5], [1, 1, 1, 1, 1]),             # strictly increasing
        ([-5, -4, -3, -2, -1], [1] * 5),                # negatives increasing
        ([0, -1000000, 0], [1, 1, 1]),                  # extreme dip (small n)
        ([2, 2, 2, 2], [0, 1, 1, 0]),                   # only interior usable
        ([0, 0, 0, 0, 0, 0], [1, 0, 0, 0, 0, 1]),       # endpoints only: all tie at ...
        ([7, 7], [1, 1]),                               # 2-equal
        ([0, 0, 0, 0, 0, 0, 0, 0], [1] * 8),            # all equal, even/odd mid
    ]
    for costs, valid in specials:
        cases += 1
        cmp("special", costs, valid)

    # -- randomized small inputs, heavy on ties and invalid stations -------
    import random
    rng = random.Random(20261212)
    for trial in range(400):
        n = rng.choice([0, 1, 2, 3, 4, 6, 9, 13, 21, 40])
        span = rng.choice([1, 2, 3, 5, 9, 25, 200])
        shape = trial % 4
        if shape == 0:                                  # dense duplicate costs
            costs = [rng.randrange(-span // 2 - 1, span - span // 2)
                     for _ in range(n)]
        elif shape == 1:                                # mirror-symmetric
            half = [rng.randrange(0, span + 1) for _ in range((n + 1) // 2)]
            costs = (half + half[::-1])[:n]
        elif shape == 2:                                # all equal
            costs = [rng.randrange(-3, 4)] * n
        else:                                           # wide random
            costs = [rng.randrange(-1000, 1000) for _ in range(n)]
        invalid_rate = rng.choice([0, 1, 2, 3, 5])
        valid = [1 if (invalid_rate and rng.randrange(invalid_rate) == 0) else
                 (0 if invalid_rate else 1) for _ in range(n)]
        if n and rng.randrange(2):                      # sometimes force index 0
            valid[0] = 1
        cases += 1
        if not cmp("trial%d:%d" % (trial, shape), costs, valid):
            break

    return {
        "name": "brute_force",
        "pass": not failures,
        "detail": {"cases": cases, "failures": failures[:5]},
    }


def _median_ms(binary, args, repeats):
    vals = []
    for _ in range(repeats):
        vals.append(run(binary, args)["times"][0])
    return statistics.median(vals)


def check_budget(fast, ref, repeats):
    # Timing comes from inside each binary, around work() only: inputs are
    # already resident in memory; preparation and result assembly are included.
    fb = _median_ms(fast, [1, 17, 5], repeats)
    rb = _median_ms(ref, [1, 17, 5], repeats)
    ratio = fb / rb if rb else float("inf")
    return {
        "name": "budget",
        "pass": bool(ratio <= BUDGET_RATIO),
        "detail": {"fast_median_ms": round(fb, 6),
                   "reference_median_ms": round(rb, 6),
                   "ratio": round(ratio, 5),
                   "budget_ratio": round(BUDGET_RATIO, 5),
                   "speedup": round(1.0 / ratio, 1) if ratio else None},
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--timing-repeats", type=int, default=9)
    ap.add_argument("--seeds", type=int, default=8)
    args = ap.parse_args()

    tmp = tempfile.mkdtemp(prefix="n28test_")
    ref = build(os.path.join(HERE, "N28.cpp"), os.path.join(tmp, "ref"))
    fast = build(os.path.join(HERE, "main_fast.cpp"), os.path.join(tmp, "fast"))

    # The published sample is irreducible: any failure here is fatal.
    sample = check_sample(fast, ref)
    seeds = list(range(1, args.seeds + 1)) + [17, 42, 1234]

    checks = [
        sample,
        check_full_agreement(fast, ref, seeds),
        check_brute_force(tmp),
        check_budget(fast, ref, args.timing_repeats),
    ]
    report = {
        "pass": all(c["pass"] for c in checks),
        "checks": checks,
    }
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report["pass"] else 1


if __name__ == "__main__":
    sys.exit(main())
