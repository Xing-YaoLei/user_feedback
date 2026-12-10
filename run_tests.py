"""Local test entry point for AI-060.

Run with the task interpreter:
    /Users/.../runtime/bin/python -I run_tests.py

Checks, in order:
  1. every bundled sample case, relative error <= 1e-07, compared group-wise;
  2. extra seeds, cross-checked against an independent high-precision
     (decimal) reference implementation of the same statistic;
  3. the extra-Python-allocation peak under tracemalloc, started after the
     input is constructed and before the computation begins, must be
     <= 8192 bytes -- including the result and any retained state.
"""

import decimal
import math
import sys
import tracemalloc

sys.path.insert(0, __file__.rsplit("/", 1)[0] or ".")
import fixture
import solution

RTOL = 1e-07
BUDGET = 8192

SAMPLES = [
    ((0, 0, 13), 0.07136910485385141),
    ((1, 0, 13), 0.011895639153791446),
    ((0, 1, 13), 0.031691667671745284),
    ((1, 1, 13), 0.007335371888417614),
    ((1, 1, 61), 0.007116214049152561),
    ((1, 1, 97), 0.007116214049152561),
]

failures = []


def check(name, ok, detail):
    print(f"{'PASS' if ok else 'FAIL'}  {name}: {detail}")
    if not ok:
        failures.append(name)


def reference(a, b, seed):
    """Independent binary64-exact reference: Decimal reduction, n-1 variance."""
    decimal.getcontext().prec = 90
    D = decimal.Decimal
    rows = fixture.observations(a, b, seed)
    n = 799 if a else 33
    hits = [0] * (2 * n)
    for i, s, v in rows:
        if v > 0.6:
            hits[2 * i + s] += 1
    means = [(hits[2 * i] + hits[2 * i + 1]) / 2 for i in range(n)]
    m = sum(D(x) for x in means) / n
    ss = sum((D(x) - m) ** 2 for x in means)
    return float((ss / (n - 1) / n).sqrt())


# ---- 1. bundled sample cases, group-wise --------------------------------
for (a, b, seed), expected in SAMPLES:
    got = solution.standard_error(fixture.observations(a, b, seed))
    rel = abs(got - expected) / abs(expected)
    check(
        f"sample a={a} b={b} seed={seed}",
        rel <= RTOL,
        f"got {got!r} expected {expected!r} rel={rel:.3e} (<= {RTOL:g})",
    )

# ---- 2. extra seeds vs independent reference ----------------------------
extra = []
for a in (0, 1):
    for b in (0, 1):
        for seed in (1, 2, 3, 13, 61, 97, 101, 2027):
            extra.append((a, b, seed))
for a, b, seed in extra:
    got = solution.standard_error(fixture.observations(a, b, seed))
    exp = reference(a, b, seed)
    rel = abs(got - exp) / abs(exp) if exp else abs(got)
    check(
        f"seed a={a} b={b} seed={seed}",
        rel <= RTOL,
        f"got {got!r} ref {exp!r} rel={rel:.3e}",
    )

# ---- 2b. pairing actually matters (independent-side fallback differs) ---
diffs = []
for a, b, seed in ((1, 1, 13), (0, 1, 13), (1, 1, 61)):
    rows = fixture.observations(a, b, seed)
    hits = [1 if v > 0.6 else 0 for _i, _s, v in rows]
    n = len(hits)
    m = sum(hits) / n
    se_indep = math.sqrt(sum((h - m) ** 2 for h in hits) / (n - 1) / n)
    se_pair = solution.standard_error(rows)
    diffs.append(abs(se_indep - se_pair) > 1e-9)
check(
    "paired != independent-side reduction",
    all(diffs),
    f"paired statistic separates from the independent-trials fallback on {sum(diffs)}/{len(diffs)} cases",
)

# ---- 3. memory: measured after input construction, before computation ---
mem_rows = []


def measure(a, b, seed):
    rows = fixture.observations(a, b, seed)  # built OUTSIDE the meter
    tracemalloc.start()
    try:
        result = solution.standard_error(rows)
        _cur, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    mem_rows.append((a, b, seed, peak, result))
    return peak, result


worst = (0, 0, 0, -1, 0.0)
for a, b, seed in ((0, 0, 13), (1, 0, 13), (0, 1, 13), (1, 1, 13), (1, 1, 97)):
    peak, result = measure(a, b, seed)
    if peak > worst[3]:
        worst = (a, b, seed, peak, result)
    check(
        f"memory a={a} b={b} seed={seed}",
        peak <= BUDGET,
        f"extra allocation peak {peak} bytes (<= {BUDGET}), result {result!r}",
    )
print(f"      worst-case peak: {worst[3]} bytes at a={worst[0]} b={worst[1]} seed={worst[2]}")

# ---- summary ------------------------------------------------------------
print()
if failures:
    print(f"FAILED {len(failures)} check(s): {failures}")
    sys.exit(1)
print(f"ALL CHECKS PASSED ({len(SAMPLES)} samples, {len(extra)} extra seeds, {len(mem_rows)} memory runs)")
