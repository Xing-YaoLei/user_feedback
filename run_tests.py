"""Local test entry point for AI-058.

Run with the task interpreter:

    /Users/.../runtime/bin/python run_tests.py

Checks, in order:

1. statistic definition against an independent high-precision (Decimal, 90
   digit) reference built directly from the definition of classic unsplit,
   untransformed R-hat;
2. the published sample values (seed 13 initial + seven revision batches, and
   the four (a, b) flag combinations plus seeds 61 and 97);
3. single-pass behaviour: the archived rows are handed over as a one-shot
   iterator and are never re-read;
4. atomic batch semantics for sequence batches;
5. working memory: tracemalloc started after the inputs are constructed and
   before the computation, peak allocation over the whole call <= 8192 bytes.

The reference is intentionally written from the statistic definition, not
from the implementation, so agreement is evidence and not tautology.
"""

import sys
import os
import math
import tracemalloc
from decimal import Decimal as D, getcontext

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import fixture          # noqa: E402  (provided input generator)
import solution         # noqa: E402  (implementation under test)

getcontext().prec = 90
REL_TOL = 1e-07
MEM_BUDGET = 8192

PUBLISHED_SEED13 = [
    1.1113153095429473,
    1.1038284374816834,
    1.1049283517597281,
    1.102381430935673,
    1.0998259421990169,
    1.0933638721939232,
    1.0895216517802235,
    1.0763356439748188,
]

PUBLISHED_INITIAL = {
    (0, 0, 13): 1.1113153095429473,
    (1, 0, 13): 1.1113153095429473,
    (0, 1, 13): 1.1113153095429473,
    (1, 1, 13): 1.1113153095429473,
    (1, 1, 61): 1.1155593569076592,
    (1, 1, 97): 1.093245908838897,
}


# ---------------------------------------------------------------------------
# independent high-precision reference (Decimal, straight from the definition)
# ---------------------------------------------------------------------------
def reference_series(rows, revision_batches):
    """Classic R-hat after the initial archive and after each revision batch.

    Values are converted with ``D.from_float`` so the reference sees exactly
    the binary64 inputs the implementation sees.
    """
    labels = [k for k, _ in rows]
    flat = [D.from_float(float(v)) for _, v in rows]
    order = sorted(set(labels))
    m = len(order)

    chain_rows = {k: [] for k in order}
    for i, k in enumerate(labels):
        chain_rows[k].append(i)
    n = len(chain_rows[order[0]])
    assert all(len(chain_rows[k]) == n for k in order), "chains must be equal length"
    pos_of = {}
    for k in order:
        for p, i in enumerate(chain_rows[k]):
            pos_of[i] = (k, p)
    chains = {k: [flat[i] for i in chain_rows[k]] for k in order}

    def rhat():
        stats = []
        for k in order:
            xs = chains[k]
            mean = sum(xs) / D(n)
            var = sum((x - mean) ** 2 for x in xs) / D(n - 1)
            stats.append((mean, var))
        w = sum(v for _, v in stats) / D(m)
        grand = sum(u for u, _ in stats) / D(m)
        b = D(n) * sum((u - grand) ** 2 for u, _ in stats) / D(m - 1)
        var_hat = (D(n - 1) / D(n)) * w + b / D(n)
        return (var_hat / w).sqrt()

    out = [rhat()]
    for batch in revision_batches:
        for i, old, new in batch:
            k, p = pos_of[i]
            assert chains[k][p] == D.from_float(float(old[1])), "revision old value mismatch"
            chains[k][p] = D.from_float(float(new[1]))
        out.append(rhat())
    return out


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------
def relerr(got, ref):
    return abs(got - float(ref)) / abs(float(ref))


def measure(rows, batches):
    """Peak traced allocation of one whole call, inputs excluded."""
    tracemalloc.start()
    try:
        base = tracemalloc.get_traced_memory()[0]
        result = solution.run(rows, batches)
        current, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    # peak counts allocations made after start(); base is ~0 on a fresh start
    return result, peak - base


class Checker:
    def __init__(self):
        self.passed = 0
        self.failed = 0
        self.peak = 0

    def check(self, name, ok, detail=""):
        if ok:
            self.passed += 1
            print("PASS  %s%s" % (name, ("  " + detail) if detail else ""))
        else:
            self.failed += 1
            print("FAIL  %s%s" % (name, ("  " + detail) if detail else ""))


# ---------------------------------------------------------------------------
# tests
# ---------------------------------------------------------------------------
def main():
    c = Checker()

    print("=" * 72)
    print("AI-058  classic unsplit, untransformed R-hat monitor")
    print("=" * 72)

    # --- 1. published initial values -------------------------------------
    print("\n[1] published initial values")
    for (a, b, seed), want in PUBLISHED_INITIAL.items():
        rows = fixture.observations(a, b, seed)
        batches = [list(x) for x in fixture.revisions(rows, seed)]
        got = solution.run(rows, batches)
        e = relerr(got[0], want)
        c.check("observations(%d,%d,%d) initial" % (a, b, seed),
                e <= REL_TOL, "got %.17g  expected %.17g  relerr %.2e" % (got[0], want, e))

    # --- 2. published seed-13 revision series ----------------------------
    print("\n[2] published seed-13 revision series (initial + 7 batches)")
    rows = fixture.observations(1, 1, 13)
    batches = [list(x) for x in fixture.revisions(rows, 13)]
    got = solution.run(rows, batches)
    c.check("series length", len(got) == len(PUBLISHED_SEED13),
            "%d publications" % len(got))
    worst = 0.0
    for i, want in enumerate(PUBLISHED_SEED13):
        e = relerr(got[i], want)
        worst = max(worst, e)
        c.check("seed13 publication %d" % i, e <= REL_TOL,
                "got %.17g  expected %.17g  relerr %.2e" % (got[i], want, e))
    print("     seed13 worst relative error: %.3e" % worst)

    # --- 3. cross-seed agreement with the Decimal reference --------------
    print("\n[3] cross-seed agreement with independent 90-digit reference")
    cases = [(0, 0, 13), (1, 0, 13), (0, 1, 13), (1, 1, 13),
             (1, 1, 61), (1, 1, 97), (1, 1, 0), (0, 1, 7),
             (1, 0, 42), (0, 0, 123), (1, 1, 2024), (0, 1, 5)]
    worst = 0.0
    for (a, b, seed) in cases:
        rows = fixture.observations(a, b, seed)
        batches = [list(x) for x in fixture.revisions(rows, seed)]
        ref = reference_series(rows, batches)
        got = solution.run(rows, batches)
        errs = [relerr(g, r) for g, r in zip(got, ref)]
        worst = max(worst, max(errs))
        c.check("observations(%d,%d,%d) vs reference" % (a, b, seed),
                len(got) == len(ref) and max(errs) <= REL_TOL,
                "max relerr %.2e" % max(errs))
    print("     cross-seed worst relative error: %.3e" % worst)

    # --- 4. one-shot archive pass (no re-reading historical chains) ------
    print("\n[4] single-pass archive")
    rows = fixture.observations(1, 1, 13)
    batches = [list(x) for x in fixture.revisions(rows, 13)]
    once = solution.run(iter(rows), iter(batches))
    twice = solution.run(rows, batches)
    c.check("one-shot iterator equals list input", once == twice)
    consumed = []
    def counting():
        for r in rows:
            consumed.append(1)
            yield r
    solution.run(counting(), batches)
    c.check("each row consumed exactly once",
            len(consumed) == len(rows), "%d of %d" % (len(consumed), len(rows)))
    lazy = solution.run(iter(rows), (iter(b) for b in batches))
    c.check("lazy generator batches accepted", lazy == twice)

    # --- 5. atomic batch semantics ---------------------------------------
    print("\n[5] atomic batch semantics")
    good = [list(x) for x in fixture.revisions(rows, 13)]
    m = solution.RhatMonitor()
    it = iter(rows)
    first = next(it)
    m.set_origin(first[1])
    m.observe(first[0], first[1])
    for chain, value in it:
        m.observe(chain, value)
    before = m.rhat()
    bad_batch = [good[0][0]]
    bad_batch.append((good[0][1][0], good[0][1][1], good[0][1][2]))
    bad_batch.append((999999, ("no-such-chain", 0.0), ("no-such-chain", 1.0)))
    try:
        m.revise_batch(bad_batch)
    except solution.RevisionError:
        pass
    after = m.rhat()
    c.check("malformed sequence batch leaves state untouched", before == after)

    # --- 6. working memory ------------------------------------------------
    print("\n[6] working memory (tracemalloc after input construction)")
    peaks = []
    for (a, b, seed) in [(1, 1, 13), (0, 0, 13), (1, 1, 97)]:
        rows = fixture.observations(a, b, seed)
        batches = [list(x) for x in fixture.revisions(rows, seed)]
        result, peak = measure(rows, batches)
        peaks.append(peak)
        c.check("peak allocation %s" % ((a, b, seed),), peak <= MEM_BUDGET,
                "%d bytes (budget %d)" % (peak, MEM_BUDGET))
    print("     worst peak allocation: %d bytes" % max(peaks))
    c.peak = max(peaks)

    # --- 7. persistent-state footprint of the monitor --------------------
    print("\n[7] monitor footprint")
    tracemalloc.start()
    mon = solution.RhatMonitor()
    for chain, value in rows:
        mon.observe(chain, value)
    current, peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    c.check("monitor state <= budget", current <= MEM_BUDGET,
            "%d bytes live, %d bytes peak" % (current, peak))

    # --- summary ----------------------------------------------------------
    print("\n" + "=" * 72)
    print("passed %d, failed %d, worst peak %d bytes"
          % (c.passed, c.failed, c.peak))
    print("=" * 72)
    return 0 if c.failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
