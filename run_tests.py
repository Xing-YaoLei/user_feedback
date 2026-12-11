#!/usr/bin/env python3
"""Local test entry point for AI-20261211-N30
("全是负相似度时空白参考能赢").

Requirement baseline (User Prompt, verbatim intent):
  * 340 queries are scored against 340 signed sparse 2600-dimension references
    by exact integer inner product;
  * each query returns the highest similarity and the smallest reference id
    achieving it;
  * a comparison with zero coordinate intersection scores 0 and still takes
    part in the ranking;
  * long-tail sparse dimensions coexist with a few shared hot dimensions;
  * scores and ids must be point-for-point exact;
  * the single-threaded full-query run must take at most 1/8 of the same
    machine reference time.

Checks, all in the fixed single-threaded environment:
  1. sample_replay - kind 0 / seed 17 reproduces the published 28-item result
                     (count, fingerprint and 12-value preview).
  2. cross_check   - reference N30.cpp vs main_fast.cpp emit the identical
                     size/fingerprint over kinds 0/1/2 and many seeds, plus
                     full 680-value equality on several seeds.
  3. brute_force   - the optimized n30::solve path (via probe.cpp) vs an
                     independent O(m^2*w) Python oracle written straight from
                     the prompt: hand-built adversarial matrices (all-negative
                     scores, blank references, exact ties, zero intersections,
                     hot-dim cancellation, min/max values) plus randomized
                     sparse matrices across sizes and widths.
  4. budget        - medians of the two binaries on both 340x2600 axes, timed
                     from inputs already resident in memory (index preparation
                     and result assembly are inside the timed region); the
                     optimized median must be <= 1/8 of the reference median.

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

SAMPLE_SIZE = 28
SAMPLE_FINGERPRINT = 1528280056953912033
SAMPLE_PREVIEW = [13, 980, 13, 2058, 13, 1960, 13, 147, 12, 84, 13, 735]
BUDGET_RATIO = 1.0 / 8.0
MASK = (1 << 64) - 1


def fingerprint(values):
    """64-bit hash identical to bench() in N30.cpp / main_fast.cpp."""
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
    vals = [int(x) for x in lines[1].split()] if len(lines) > 1 else []
    return {
        "size": int(head[0]),
        "fingerprint": int(head[1]),
        "times": [float(x) for x in head[2:]],
        "values": vals,
    }


# --------------------------------------------------------------------------
# Independent oracle: literal dense transcription of the User Prompt.
# --------------------------------------------------------------------------
def oracle(reference, query):
    """For each query return flat [index, score, index, score, ...].

    Inner products use exact integer arithmetic; rows are visited in ascending
    order and the best is replaced only on a strictly greater score, so the
    smallest reference id wins every tie.  Coordinates absent from either side
    contribute nothing, so a zero-intersection pair naturally scores 0.
    The number of queries need not equal the number of reference rows.
    """
    m = len(reference)
    w = len(reference[0]) if m else 0
    flat = []
    for row in query:
        best = -(1 << 63)
        index = 0
        for i in range(m):
            s = 0
            ref = reference[i]
            for j in range(w):
                s += row[j] * ref[j]
            if s > best:
                best = s
                index = i
        flat.append(index)
        flat.append(best)
    return flat


def make_probe(tmp):
    exe = os.path.join(tmp, "probe")
    subprocess.run([CLANG] + CXXFLAGS + ["-I", HERE, "-o", exe,
                                         os.path.join(HERE, "probe.cpp")],
                   check=True, cwd=HERE)
    return exe


def probe_run(exe, reference, query):
    m, w = len(reference), len(reference[0])
    nq = len(query)
    lines = [f"{m} {nq} {w}"]
    lines += [" ".join(str(x) for x in row) for row in reference]
    lines += [" ".join(str(x) for x in row) for row in query]
    r = subprocess.run([exe], input="\n".join(lines) + "\n",
                       capture_output=True, text=True, check=True)
    flat = []
    for line in r.stdout.splitlines():
        idx, score = line.split()
        flat.extend([int(idx), int(score)])
    return flat


def check_sample_replay(fast, ref):
    s = run(fast, [0, 17, 5, "values"])
    sr = run(ref, [0, 17, 5, "values"])
    ok = (s["size"] == SAMPLE_SIZE
          and s["fingerprint"] == SAMPLE_FINGERPRINT
          and s["values"][:12] == SAMPLE_PREVIEW
          and (sr["size"], sr["fingerprint"], sr["values"])
              == (s["size"], s["fingerprint"], s["values"]))
    return {
        "name": "sample_replay",
        "pass": bool(ok),
        "detail": {"size": s["size"], "fingerprint": s["fingerprint"],
                   "preview": s["values"][:12],
                   "expected_preview": SAMPLE_PREVIEW,
                   "matches_reference":
                       (sr["size"], sr["fingerprint"], sr["values"])
                       == (s["size"], s["fingerprint"], s["values"])},
    }


def check_cross_check(ref, fast, seeds):
    failures = []
    fp_cases = 0
    full_cases = 0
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
                                 enumerate(zip(ra["values"], fa["values"]))
                                 if a != b), None)
                    failures.append({"kind": kind, "seed": seed,
                                     "full_value_mismatch_at": diff})
    return {
        "name": "cross_check",
        "pass": not failures,
        "detail": {"fingerprint_cases": fp_cases,
                   "full_value_cases": full_cases,
                   "failures": failures[:5]},
    }


def check_brute_force(probe):
    rng = random.Random(20261212)
    failures = []
    cases = 0

    def cmp(label, reference, query):
        nonlocal cases
        cases += 1
        got = probe_run(probe, reference, query)
        want = oracle(reference, query)
        if got != want:
            first = next((k for k in range(len(want)) if got[k] != want[k]), None)
            failures.append({"case": label, "m": len(reference),
                             "w": len(reference[0]), "at": first,
                             "got": got[first:first + 4] if first is not None else None,
                             "want": want[first:first + 4] if first is not None else None})

    def zeros(m, w):
        return [[0] * w for _ in range(m)]

    # -- hand-built adversarial matrices -----------------------------------
    # 1. Blank references: every inner product is 0, index 0 must win.
    ref = zeros(3, 8)
    qry = [[1, -2, 3, 0, 0, 0, 0, 0],
           [0, 0, 0, 0, 5, -5, 2, 1],
           [-1, -1, -1, -1, -1, -1, -1, -1]]
    cmp("blank references -> all zero, id 0", ref, qry)

    # 2. All-negative similarities: the least-negative reference wins, never a
    #    fabricated zero (there is no blank row here).
    ref = [[-1, 0, 0, 0], [0, -1, 0, 0], [0, 0, -1, 0]]
    qry = [[1, 1, 1, 0], [2, 2, 2, 0]]
    cmp("all negative scores", ref, qry)

    # 3. Exact ties across several reference ids: smallest id wins.
    ref = [[1, 1, 0, 0], [1, 1, 0, 0], [0, 0, 1, 1], [0, 0, 1, 1]]
    qry = [[1, 1, 1, 1], [3, 3, 0, 0], [0, 0, 2, 2]]
    cmp("exact ties, smallest id", ref, qry)

    # 4. Zero-intersection query scores 0 against every row; rows that do
    #    intersect only with negative products must not beat the zero rows.
    ref = [[1, 0, -1, 0], [0, 0, 0, 0], [0, 2, 0, -3]]
    qry = [[0, 0, 1, 1], [4, 0, 4, 0]]
    cmp("zero intersection participates", ref, qry)

    # 5. Hot-dimension cancellation: hot products cancel to 0 while a cold
    #    coincidence decides the ranking.
    ref = [[7, 0, 0, 0], [-7, 9, 0, 0], [7, 0, 3, 0]]
    qry = [[1, 1, 1, 0]]
    cmp("hot cancellation + cold winner", ref, qry)

    # 6. Min/max generator-range values, single row, no overflow at w=8.
    ref = [[50, -50, 47, -47, 0, 0, 0, 0]]
    qry = [[47, -47, -50, 50, 1, 1, 1, 1]]
    cmp("extreme values", ref, qry)

    # 7. Width crossing the 199 hot-column boundary (hot cols 0 and 199).
    w = 205
    ref = zeros(4, w)
    qry = zeros(3, w)
    ref[0][199] = 11
    ref[1][199] = 11
    ref[2][200] = 5
    ref[3][0] = -9
    qry[0][199] = 4
    qry[0][200] = 7
    qry[1][0] = 2
    qry[2][199] = 1
    cmp("hot boundary width 205", ref, qry)

    # 8. Single row / single dimension edge cases.
    cmp("1x1 zero", [[0]], [[0]])
    cmp("1x1 nonzero", [[7]], [[-3]])
    cmp("1x8 sparse", [[0, 0, 3, 0, 0, 0, 0, 0]],
        [[0, 0, 0, 0, 0, 0, 0, 9]])

    # -- randomized sparse matrices ----------------------------------------
    for trial in range(180):
        m = rng.choice([1, 2, 3, 5, 8, 13, 27, 40])
        w = rng.choice([1, 2, 4, 13, 52, 199, 200, 201, 400])
        density = rng.choice([0.0, 0.02, 0.08, 0.25, 0.6])
        span = rng.choice([1, 3, 10, 50])
        shape = trial % 3

        def cell():
            if rng.random() >= density:
                return 0
            if shape == 1:                       # non-positive values
                return -rng.randrange(0, span + 1)
            if shape == 2:                       # non-negative values
                return rng.randrange(0, span + 1)
            return rng.randrange(-span, span + 1)

        ref = [[cell() for _ in range(w)] for _ in range(m)]
        qry = [[cell() for _ in range(w)] for _ in range(m)]
        # Always force the generator-style hot columns on some trials.
        if trial % 4 == 0 and w >= 2:
            for r in range(m):
                for d in range(0, w, 199):
                    ref[r][d] = rng.randrange(-span, span + 1)
                    qry[r][d] = rng.randrange(-span, span + 1)
        cmp(f"random trial {trial} m={m} w={w}", ref, qry)

    return {
        "name": "brute_force",
        "pass": not failures,
        "detail": {"cases": cases, "failures": failures[:5]},
    }


def median_ms(binary, args, repeats):
    samples = []
    for _ in range(repeats):
        samples.append(run(binary, args)["times"][0])
    return statistics.median(samples)


def check_budget(ref, fast, repeats):
    detail = {}
    ok = True
    for kind in (1, 2):
        r_ms = median_ms(ref, [kind, 17, 5], repeats)
        f_ms = median_ms(fast, [kind, 17, 5], repeats)
        ratio = f_ms / r_ms if r_ms else float("inf")
        detail[f"kind_{kind}"] = {
            "reference_median_ms": round(r_ms, 4),
            "optimized_median_ms": round(f_ms, 4),
            "ratio": round(ratio, 5),
            "speedup": round(1.0 / ratio, 1) if ratio else None,
        }
        ok = ok and ratio <= BUDGET_RATIO
    detail["budget_ratio"] = BUDGET_RATIO
    detail["shape"] = {"m": 340, "w": 2600, "threads": 1}
    return {"name": "budget", "pass": bool(ok), "detail": detail}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--timing-repeats", type=int, default=9)
    ap.add_argument("--seeds", type=int, default=10)
    args = ap.parse_args()

    tmp = tempfile.mkdtemp(prefix="n30test_")
    ref = build(os.path.join(HERE, "N30.cpp"), os.path.join(tmp, "ref"))
    fast = build(os.path.join(HERE, "main_fast.cpp"), os.path.join(tmp, "fast"))
    probe = make_probe(tmp)

    seeds = [17] + [s for s in range(1, args.seeds + 1) if s != 17] + [42, 1234]
    checks = [
        check_sample_replay(fast, ref),
        check_cross_check(ref, fast, seeds),
        check_brute_force(probe),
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
