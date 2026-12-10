#!/usr/bin/python
"""Local verification entry point for AI-048.

Run with the pinned interpreter:

    /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python \
        run_tests.py

Sections
--------
1. samples:      the six published decision samples (rel. error <= 1e-7).
2. revisions:    the eight published values for seed 13 (initial + 7 groups).
3. cross-seed:   the whole (a, b, seed) space against an independent Decimal
                 reference, also under large shared offsets and revisions.
4. degeneracy:   extreme shared offsets must not collapse to "empty" (0) or to
                 "everyone equal" (n), which is what naive exp() does.
5. single-pass:  the initial stream is consumed exactly once, never restarted.
6. working-set:  tracemalloc peak of the whole call (state + results) <= 8192 B.
7. exactness:    the fixed anchor, bit-exact add/remove cancellation, the
                 multiset-update semantics of correction batches, labelled
                 payloads, and statelessness across calls.
8. envelope:     wide-but-legal log-weight spreads and offsets to +-1e15.
"""

import gc
import importlib.util
import os
import sys
import tracemalloc
import unittest
from decimal import Decimal as D, localcontext

HERE = os.path.dirname(os.path.abspath(__file__))
TOL = 1e-07
LIMIT = 8192


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


fixture = _load("fixture_a1048", os.path.join(HERE, "fixture.py"))
ess = _load("ess_a1048", os.path.join(HERE, "ess.py"))


# ---------------------------------------------------------------- reference
def _ess_dec(values):
    """ESS of exp(value) computed with 60 significant digits."""
    with localcontext() as ctx:
        ctx.prec = 60
        top = max(D(v) for v in values)
        s = sum((D(v) - top).exp() for v in values)
        q = sum((2 * (D(v) - top)).exp() for v in values)
        return s * s / q


def reference_series(rows, batches):
    """Exact-per-publication reference series for the given rows/batches."""
    live = list(rows)
    out = [_ess_dec(live)]
    for batch in batches:
        for index, old, new in batch:
            assert live[index] == old, "revision names a stale old value"
            live[index] = new
        out.append(_ess_dec(live))
    return out


def fixture_case(a, b, seed, offset=0.0):
    """Observations, provider-held revision messages, Decimal reference series."""
    rows = [v + offset for v in fixture.observations(a, b, seed)]
    batches = list(fixture.revisions(rows, seed))
    ref = reference_series(rows, batches)
    return rows, batches, ref


def relerr(got, ref):
    return float(abs(D(got) - ref) / ref)


def solve(rows, batches):
    return ess.valid_sample_size(rows, batches)


# ---------------------------------------------------------------- 1. samples
SAMPLES = [
    ((0, 0, 13), 85.73640321387086),
    ((1, 0, 13), 85.73640321387086),
    ((0, 1, 13), 85.73640321387086),
    ((1, 1, 13), 85.73640321387086),
    ((1, 1, 61), 71.62554206820623),
    ((1, 1, 97), 92.25930160327191),
]

SEED13_SERIES = [
    85.73640321387086,
    82.79574820052109,
    82.84709921987259,
    82.52422288469529,
    79.70267065597966,
    78.72425917160218,
    78.92670592947377,
    78.2476218000479,
]


class SampleTests(unittest.TestCase):
    def test_decision_samples(self):
        for args, expected in SAMPLES:
            rows, batches, _ = fixture_case(*args)
            got = solve(rows, batches)[0]
            self.assertLessEqual(relerr(got, D(expected)), TOL, (args, got, expected))

    def test_published_revision_series(self):
        for args in ((0, 0, 13), (1, 0, 13), (0, 1, 13), (1, 1, 13)):
            rows, batches, _ = fixture_case(*args)
            got = solve(rows, batches)
            self.assertEqual(len(got), len(SEED13_SERIES))
            for k, (g, e) in enumerate(zip(got, SEED13_SERIES)):
                self.assertLessEqual(relerr(g, D(e)), TOL, (args, k, g, e))

    def test_offsets_leave_the_samples_unchanged(self):
        # A shared offset multiplies every weight; the normalised weights -- and
        # therefore the reported ESS -- are unchanged.
        rows0, _, ref0 = fixture_case(1, 1, 13)
        for offset in (-1e3, 1e3, -1e5, 1e5, 1e7, -1e12, 1e15):
            rows = [v + offset for v in rows0]
            batches = list(fixture.revisions(rows, 13))
            got = solve(rows, batches)
            for k, r in enumerate(ref0):
                self.assertLessEqual(relerr(got[k], r), TOL, (offset, k, got[k], r))


# ------------------------------------------------------------ 3. cross-seed
class CrossSeedTests(unittest.TestCase):
    def test_all_seeds_against_decimal(self):
        worst = 0.0
        cases = 0
        for a in (0, 1):
            for b in (0, 1):
                for seed in range(19):
                    rows, batches, ref = fixture_case(a, b, seed)
                    got = solve(rows, batches)
                    self.assertEqual(len(got), 8, (a, b, seed))
                    for k, r in enumerate(ref):
                        e = relerr(got[k], r)
                        worst = max(worst, e)
                        cases += 1
                        self.assertLessEqual(e, TOL, (a, b, seed, k, got[k], str(r)))
        print("    cross-seed: %d publications, worst rel. error %.3e" % (cases, worst))

    def test_all_seeds_large_offsets(self):
        worst = 0.0
        for offset in (-900.0, 900.0, -1e4, 1e4, -1e9, 1e9, -1e15, 1e15):
            for a in (0, 1):
                for seed in range(19):
                    rows, batches, ref = fixture_case(a, 1, seed, offset)
                    got = solve(rows, batches)
                    for k, r in enumerate(ref):
                        e = relerr(got[k], r)
                        worst = max(worst, e)
                        self.assertLessEqual(e, TOL, (offset, a, seed, k))
        print("    offset sweep: worst rel. error %.3e" % worst)


# ------------------------------------------------------------ 4. degeneracy
class DegeneracyTests(unittest.TestCase):
    def test_no_empty_batch_at_very_negative_offset(self):
        rows, batches, ref = fixture_case(1, 1, 13, -1e6)
        got = solve(rows, batches)
        for k, (g, r) in enumerate(zip(got, ref)):
            self.assertGreater(g, 0.0, k)
            self.assertLessEqual(relerr(g, r), TOL, (k, g, str(r)))

    def test_not_all_weights_equal_at_very_positive_offset(self):
        n = len(fixture.observations(1, 1, 13))
        rows, batches, ref = fixture_case(1, 1, 13, 1e6)
        got = solve(rows, batches)
        for k, (g, r) in enumerate(zip(got, ref)):
            self.assertLess(g, n - 1, k)          # not the degenerate "everyone equal"
            self.assertLessEqual(relerr(g, r), TOL, (k, g, str(r)))

    def test_equal_weights_give_n(self):
        acc = ess.ESSAccumulator()
        for _ in range(37):
            acc.add(-1234.5)
        self.assertEqual(acc.value(), 37.0)
        self.assertEqual(acc.count, 37)

    def test_empty_population(self):
        acc = ess.ESSAccumulator()
        self.assertEqual(acc.value(), 0.0)
        self.assertEqual(ess.valid_sample_size([], []), [0.0])


# ----------------------------------------------------------- 5. single-pass
class SinglePassTests(unittest.TestCase):
    def test_stream_consumed_once(self):
        rows, batches, ref = fixture_case(1, 1, 13)

        class Once:
            def __init__(self, data):
                self.data = data
                self.used = False
                self.pulled = 0

            def __iter__(self):
                if self.used:
                    raise AssertionError("initial stream iterated twice")
                self.used = True
                for v in self.data:
                    self.pulled += 1
                    yield v

        stream = Once(rows)
        got = ess.valid_sample_size(stream, batches)
        self.assertTrue(stream.used)
        self.assertEqual(stream.pulled, len(rows))
        for k, r in enumerate(ref):
            self.assertLessEqual(relerr(got[k], r), TOL, k)

    def test_state_independent_of_batch_shape(self):
        # Every prefix of the correction groups must reproduce the reference at
        # that prefix: groups never depend on each other.
        rows, batches, _ = fixture_case(1, 1, 13)
        for cut in range(1, 8):
            prefix = batches[:cut]
            live = list(rows)
            for batch in prefix:
                for i, old, new in batch:
                    live[i] = new
            got = ess.valid_sample_size(rows, prefix)
            self.assertEqual(len(got), cut + 1)
            self.assertLessEqual(relerr(got[-1], _ess_dec(live)), TOL)

    def test_no_history_retained(self):
        # Persistent state is one anchor, two integers and a count: nothing that
        # can hold the stream, and no reference back to an observation object.
        rows, batches, _ = fixture_case(1, 1, 13)
        acc = ess.ESSAccumulator()
        for v in rows:
            acc.add(v)
        held = [getattr(acc, s) for s in acc.__slots__]
        self.assertTrue(all(isinstance(x, (type(None), int, float)) for x in held), held)
        self.assertFalse(any(isinstance(x, (list, dict, set, tuple)) for x in held))
        self.assertLessEqual(len(acc.__slots__), 6)


# ---------------------------------------------------------- 6. working set
class WorkingSetTests(unittest.TestCase):
    def _peak(self, rows, batches):
        gc.collect()
        tracemalloc.start()
        base = tracemalloc.get_traced_memory()[0]
        got = ess.valid_sample_size(rows, batches)
        cur, peak = tracemalloc.get_traced_memory()
        tracemalloc.stop()
        return got, cur - base, peak - base

    def test_peak_under_limit(self):
        worst = 0
        for offset in (0.0, -1e6, 1e6, -1e12):
            for a in (0, 1):
                for seed in range(19):
                    rows, batches, ref = fixture_case(a, 1, seed, offset)
                    got, cur, peak = self._peak(rows, batches)
                    worst = max(worst, peak)
                    self.assertLessEqual(peak, LIMIT, (offset, a, seed, peak))
                    self.assertLessEqual(cur, LIMIT, (offset, a, seed, cur))
                    self.assertLessEqual(relerr(got[0], ref[0]), TOL)
        print("    working set: worst peak %d bytes, limit %d" % (worst, LIMIT))

    def test_longest_stream(self):
        # A long synthetic stream plus periodic corrections.
        rows = [-(i % 97) - 0.5 for i in range(20000)]
        batches = [[(i, rows[i], rows[i] - 1.25)] for i in range(0, 20000, 4000)]
        got, cur, peak = self._peak(rows, batches)
        self.assertLessEqual(peak, LIMIT, peak)
        self.assertLessEqual(cur, LIMIT, cur)
        self.assertEqual(len(got), len(batches) + 1)
        ref = _ess_dec([v - 1.25 if i % 4000 == 0 else v for i, v in enumerate(rows)])
        self.assertLessEqual(relerr(got[-1], ref), TOL)

    def test_wide_but_legal_spread(self):
        # 300-nat spread: still well inside the clamp band; the state must stay
        # small and the value exact.
        rows = [i * 3.0 for i in range(101)]
        batches = [[(0, 0.0, 150.0)]]
        got, cur, peak = self._peak(rows, batches)
        self.assertLessEqual(peak, LIMIT, peak)
        live = list(rows)
        live[0] = 150.0
        self.assertLessEqual(relerr(got[-1], _ess_dec(live)), TOL)


# ----------------------------------------------------------- 7. exactness
class ExactnessTests(unittest.TestCase):
    def test_anchor_is_fixed(self):
        # The anchor must never move: a moving anchor breaks bit-exact
        # cancellation of correction terms.
        acc = ess.ESSAccumulator()
        vals = fixture.observations(1, 1, 18)
        acc.add(vals[0])
        anchor0 = acc.anchor
        for v in vals[1:]:
            acc.add(v)
            self.assertEqual(acc.anchor, anchor0)
        for i in range(0, len(vals), 7):
            acc.remove(vals[i])
            self.assertEqual(acc.anchor, anchor0)
        self.assertEqual(acc.anchor, vals[0])

    def test_add_remove_round_trip_is_exact(self):
        # Adding and removing the same value must return the state bit for bit,
        # including when the removed term dominates everything else by 1e300.
        acc = ess.ESSAccumulator()
        for v in fixture.observations(1, 1, 13):
            acc.add(v)
        before = (acc._si, acc._qi, acc.value())
        acc.add(300.0)          # e^300 heavier than the whole round
        acc.remove(300.0)
        self.assertEqual((acc._si, acc._qi), before[:2])
        self.assertEqual(acc.value(), before[2])

    def test_removal_is_exact_when_dominant_term_goes(self):
        # Remove the single heaviest sample: the residual must match a fresh
        # rebuild, not drift by the ratio of the removed mass.
        rows, _, _ = fixture_case(1, 1, 61)
        acc = ess.ESSAccumulator()
        for v in rows:
            acc.add(v)
        top = max(rows)
        acc.remove(top)
        fresh = ess.ESSAccumulator()
        live = list(rows)
        live.remove(top)
        for v in live:
            fresh.add(v)
        self.assertEqual(acc.value(), fresh.value())
        self.assertLessEqual(relerr(acc.value(), _ess_dec(live)), TOL)

    def test_apply_batch_matches_multiset_update(self):
        rows, batches, ref = fixture_case(1, 1, 13)
        acc = ess.ESSAccumulator()
        for v in rows:
            acc.add(v)
        live = list(rows)
        for batch in batches:
            acc.apply(batch)
            for i, old, new in batch:
                live[i] = new
            fresh = ess.ESSAccumulator()
            for v in live:
                fresh.add(v)
            self.assertEqual(acc.value(), fresh.value())   # same multiset, same value
        self.assertLessEqual(relerr(acc.value(), ref[-1]), TOL)

    def test_labelled_payloads(self):
        rows = [(7, -3.5), (8, -1.25), (9, -1.25), (10, -0.75)]
        batches = [[(2, (9, -1.25), (9, -4.0))]]
        got = ess.valid_sample_size(iter(rows), batches)
        flat = [v for _, v in rows]
        flat2 = [v for _, v in rows]
        flat2[2] = -4.0
        self.assertLessEqual(relerr(got[0], _ess_dec(flat)), TOL)
        self.assertLessEqual(relerr(got[1], _ess_dec(flat2)), TOL)

    def test_no_cross_call_state(self):
        rows, batches, ref = fixture_case(1, 1, 61)
        a = solve(rows, batches)
        solve(list(reversed(rows)), batches)
        b = solve(rows, batches)
        self.assertEqual(a, b)
        for k, r in enumerate(ref):
            self.assertLessEqual(relerr(b[k], r), TOL)

    def test_aliases_present(self):
        for name in ("valid_sample_size", "solve", "ess_series", "effective_sample_size"):
            self.assertTrue(hasattr(ess, name), name)
        got = ess.published_series(fixture.observations(1, 1, 61))
        self.assertEqual(len(got), 1)
        self.assertIsInstance(got[0], float)

    def test_only_stdlib(self):
        with open(os.path.join(HERE, "ess.py"), encoding="utf-8") as fh:
            src = fh.read()
        imports = [ln.strip() for ln in src.splitlines() if ln.startswith(("import ", "from "))]
        self.assertEqual(imports, ["import math"], imports)


# ------------------------------------------------------------- 8. envelope
class EnvelopeTests(unittest.TestCase):
    def test_shared_offset_alone_never_breaks(self):
        # The point of the exercise: a shared offset, however large, must leave
        # every publication intact -- never empty, never all-equal.  The offset
        # is applied to the observations *and* to the correction messages, as a
        # real provider would; only then is the series comparable.
        _, _, ref = fixture_case(1, 1, 13)
        n = len(fixture.observations(1, 1, 13))
        for offset in (-1e3, -1e9, -1e15, 1e3, 1e9, 1e15):
            rows, batches, local_ref = fixture_case(1, 1, 13, offset)
            got = solve(rows, batches)
            for k, r in enumerate(local_ref):
                self.assertGreater(got[k], 0.0)
                self.assertLess(got[k], n)
                self.assertLessEqual(relerr(got[k], r), TOL, (offset, k))
                self.assertLessEqual(relerr(got[k], ref[k]), TOL, (offset, k))

    def test_randomized_revisions_match_decimal(self):
        import random

        rng = random.Random(20261211)
        worst = 0.0
        for trial in range(40):
            offset = rng.choice([0.0, -1e6, 1e6, -1e12, 1e15])
            n = rng.randrange(2, 100)
            vals = [offset + rng.uniform(0.0, 19.0) for _ in range(n)]
            live = list(vals)
            acc = ess.ESSAccumulator()
            for v in vals:
                acc.add(v)
            for _ in range(20):
                batch = []
                for _ in range(rng.randrange(1, 20)):
                    i = rng.randrange(n)
                    old = live[i]
                    new = live[rng.randrange(n)] + rng.choice([0.0, 1e-3, -1e-3, 0.5, 3.0])
                    live[i] = new
                    batch.append((i, old, new))
                acc.apply(batch)
                e = relerr(acc.value(), _ess_dec(live))
                worst = max(worst, e)
                self.assertLessEqual(e, TOL, (trial, offset))
        print("    randomized revisions: worst rel. error %.3e" % worst)


if __name__ == "__main__":
    print("python:", sys.version.split()[0], "|", sys.executable)
    print("tolerance: %.1e | working set limit: %d bytes" % (TOL, LIMIT))
    unittest.main(verbosity=2)
