"""Local test entry point for AI-005 (mixed fine/coarse supervision head).

Run with the pinned interpreter:
    /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python run_tests.py

Covers the public acceptance conditions in ``question.json``:

* numeric   -- both columns compared element-wise against ``fixture.reference``
               with ``|got - ref| <= 1e-9 + 1e-9 * |ref|`` (abs + rel, summed);
               inf / nan patterns must match exactly.
* id        -- rows shuffled and re-split into sub-batches keep their original
               ids; results matched back by id equal the full-batch results.
* resources -- inputs built before profiling; inside a PyTorch CPU profiler
               window the largest single-operator forward
               ``self_cpu_memory_usage`` stays <= 32768 bytes.
* coverage  -- all four ``make(A, B, seed)`` combinations, plus ``long_row``
               (whole and split into its three rows arriving separately).

Everything is CPU, single-threaded, PyTorch only.
"""

from __future__ import annotations

import sys
import traceback

import torch
from torch.profiler import ProfilerActivity, profile

import fixture
import solution

torch.set_num_threads(1)

ABS_TOL = 1e-9
REL_TOL = 1e-9
MEM_LIMIT = 32768

_RESULTS = []


def record(name, ok, detail=""):
    _RESULTS.append((name, bool(ok), detail))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  {detail}" if detail else ""))
    return ok


def numeric_match(got, ref):
    """inf/nan-aware elementwise check; returns (ok, max_abs_err, note)."""
    if got.shape != ref.shape:
        return False, float("inf"), f"shape {tuple(got.shape)} != {tuple(ref.shape)}"
    if got.dtype != torch.float64:
        return False, float("inf"), f"dtype {got.dtype} != float64"

    same_inf = torch.isinf(got) & torch.isinf(ref) & (got.sign() == ref.sign())
    both_nan = torch.isnan(got) & torch.isnan(ref)
    mismatched_special = (torch.isinf(got) ^ torch.isinf(ref)) & ~both_nan
    mismatched_special |= torch.isnan(got) ^ torch.isnan(ref)

    diff = (got - ref).abs()
    diff = torch.where(same_inf | both_nan, torch.zeros_like(diff), diff)
    tol = ABS_TOL + REL_TOL * ref.abs()
    ok = bool((diff <= tol).all()) and not bool(mismatched_special.any())
    return ok, float(diff.max()), ""


def check_numeric(name, data, fn=solution.mixed_head, ref_data=None):
    ref = fixture.reference(ref_data if ref_data is not None else data)
    got = fn(*data)
    ok, maxerr, note = numeric_match(got, ref)
    return record(name, ok, note or f"max|err|={maxerr:.3e}")


def profile_max_op(fn, *args):
    """Largest single-operator forward self_cpu_memory_usage (bytes).

    ``[memory]`` pseudo-events are bookkeeping, not operators, so only named
    ATen/CPU operators are considered.
    """
    with profile(activities=[ProfilerActivity.CPU], profile_memory=True) as prof:
        fn(*args)
    best, worst = 0, ""
    for evt in prof.events():
        if evt.name.startswith("[memory]"):
            continue
        v = int(getattr(evt, "self_cpu_memory_usage", 0) or 0)
        if v > best:
            best, worst = v, evt.name
    return best, worst


# The CPU caching allocator round-to-size-class makes a single measurement
# jittery, so the acceptance check re-runs a few times and keeps the worst.
MEM_REPEATS = 5


def check_memory(name, data):
    fn = solution.mixed_head
    worst_bytes, worst_op = 0, ""
    for _ in range(MEM_REPEATS):
        best, op = profile_max_op(fn, *data)
        if best > worst_bytes:
            worst_bytes, worst_op = best, op
    return record(name, worst_bytes <= MEM_LIMIT,
                  f"maxop={worst_bytes} bytes ({worst_op}) limit={MEM_LIMIT} "
                  f"over {MEM_REPEATS} runs")


# --------------------------------------------------------------------------- #
# 1. numeric: the four make(A, B, seed) combinations, several seeds
# --------------------------------------------------------------------------- #
def test_make_combinations():
    ok = True
    for a in (False, True):
        for b in (False, True):
            for seed in (0, 5, 13, 27, 103):
                data = fixture.make(a, b, seed)
                ok &= check_numeric(
                    f"make(a={int(a)},b={int(b)},seed={seed})", data)
    return ok


# --------------------------------------------------------------------------- #
# 2. long_row: as a batch of 3, and with its three rows arriving separately
# --------------------------------------------------------------------------- #
def test_long_row():
    r, c, z = fixture.long_row()
    ok = check_numeric("long_row (3 rows together)", (r, c, z))

    # The three rows may arrive in separate calls; each must match its own
    # reference row exactly (same values, same id).
    ref = fixture.reference((r, c, z))
    parts = torch.cat([solution.mixed_head(r[i:i + 1], c, z[i:i + 1])
                       for i in range(r.shape[0])], 0)
    good, maxerr, note = numeric_match(parts, ref)
    ok &= record("long_row split into 3 separate arrivals", good,
                 note or f"max|err|={maxerr:.3e}")

    # Also: a long sample may arrive together with other rows of the same
    # vocabulary width.  Rows 3..5 are ordinary (non-long) samples.
    gen = torch.Generator().manual_seed(31)
    extra = torch.randn(3, r.shape[1], generator=gen, dtype=torch.float64)
    big_r = torch.cat([r, extra], 0)
    big_z = torch.cat([z, torch.tensor([[2], [30], [44]])], 0)
    ok &= check_numeric("long_row mixed with ordinary rows",
                        (big_r, c, big_z))
    return ok


# --------------------------------------------------------------------------- #
# 3. ids: shuffle, re-split into sub-batches, match back by original id
# --------------------------------------------------------------------------- #
def test_ids_and_shuffle():
    r, c, z = fixture.make(True, True, 21)
    ref = fixture.reference((r, c, z))
    m = r.shape[0]

    gen = torch.Generator().manual_seed(20261211)
    perm = torch.randperm(m, generator=gen)
    ids, got = solution.forward_with_ids(r[perm], c, z[perm])

    ok = record("ids equal z values in input order",
                torch.equal(ids, z[perm].reshape(-1)))
    back = torch.empty_like(ref)
    back[ids] = got
    good, maxerr, note = numeric_match(back, ref)
    ok &= record("shuffled batch matched back by id", good,
                 note or f"max|err|={maxerr:.3e}")

    # Sub-batches: each piece keeps its own ids and reproduces the rows.
    collected = torch.empty_like(ref)
    seen = []
    for lo in range(0, m, 3):
        sl = slice(lo, min(lo + 3, m))
        ids_p, got_p = solution.forward_with_ids(r[perm][sl], c, z[perm][sl])
        assert torch.equal(ids_p, z[perm][sl].reshape(-1))
        collected[ids_p] = got_p
        seen.append(ids_p)
    seen = torch.cat(seen)
    ok &= record("sub-batches cover every id exactly once",
                 torch.equal(torch.sort(seen).values, torch.sort(z.reshape(-1)).values))
    good, maxerr, note = numeric_match(collected, ref)
    ok &= record("sub-batches matched back by id", good,
                 note or f"max|err|={maxerr:.3e}")

    # Ids are not assumed to be 0..m-1: arbitrary id values must work.
    r2 = r[:4].clone()
    z_odd = torch.tensor([[1234567], [-9], [58], [3]])
    ids_o, got_o = solution.forward_with_ids(r2, c, z_odd)
    ok &= record("arbitrary (non 0..m-1) row ids preserved",
                 torch.equal(ids_o, z_odd.reshape(-1)))
    ref_o = fixture.reference((r2, c, z_odd))
    good, maxerr, note = numeric_match(got_o, ref_o)
    ok &= record("arbitrary ids give the same per-row values", good,
                 note or f"max|err|={maxerr:.3e}")
    return ok


# --------------------------------------------------------------------------- #
# 4. robustness: dtype variants, per-row c, extreme scales, tiny / empty
# --------------------------------------------------------------------------- #
def test_variants():
    ok = True
    r, c, z = fixture.make(True, True, 13)

    dense = c.expand(r.shape[0], -1).contiguous()
    ok &= check_numeric("per-row c (m, n)", (r, dense, z))

    for cdt in (torch.int64, torch.int32, torch.int16, torch.uint8):
        ok &= check_numeric(f"c dtype {str(cdt).split('.')[-1]}",
                            (r, c.to(cdt), z))

    # The contract is binary64; a float32 input is accepted and promoted, so it
    # is compared against a float64 reference computed from the very same
    # (already rounded) float32 values.  Comparing against a float32-computed
    # reference would just measure the reference's own ~1e-6 rounding.
    for rdt in (torch.float64, torch.float32):
        rr = r.to(rdt)
        ok &= check_numeric(f"r dtype {str(rdt).split('.')[-1]}",
                            (rr, c, z),
                            ref_data=(rr.to(torch.float64), c, z))

    # Huge logits: the group terms are tiny relative to the row maximum.
    for scale in (1e3, 1e8, 1e30):
        big = torch.randn(4, 205, generator=torch.Generator().manual_seed(3),
                          dtype=torch.float64) * scale
        ok &= check_numeric(f"extreme scale {scale:g}",
                            (big, torch.arange(205),
                             torch.tensor([[3], [11], [5], [19]])))

    # Row maximum outside the group of interest -> group terms underflow.
    rr = torch.zeros(2, 200, dtype=torch.float64)
    rr[0, 5] = 1e6                      # index 5: 5 % 7 == 5, row 0 group is 3
    rr[0, 12] = -1e6
    ok &= check_numeric("row max outside group (underflow path)",
                        (rr, torch.arange(200), torch.tensor([[3], [2]])))

    # Empty group: coarse probability is exactly 0, loss is +inf.
    rc = torch.randn(2, 20, generator=torch.Generator().manual_seed(4),
                     dtype=torch.float64)
    cc = torch.zeros(20, dtype=torch.int64)
    ok &= check_numeric("empty coarse group", (rc, cc, torch.tensor([[1], [0]])))

    # Tiny vocabularies exercise n < CHUNK.
    for n in (1, 2, 3, 6, 7, 8, 19, 40):
        rt = torch.randn(3, n, generator=torch.Generator().manual_seed(n),
                         dtype=torch.float64)
        ok &= check_numeric(f"tiny vocab n={n}",
                            (rt, torch.arange(n), torch.tensor([[0], [4], [9]])))

    # Constant logits (ties everywhere in the row max).
    rt = torch.full((3, 16511), -1e5, dtype=torch.float64)
    rt[1, 3] = 1e5
    ok &= check_numeric("constant logits", (rt, torch.arange(16511),
                                            torch.tensor([[7], [14], [21]])))

    # Group terms whose exp() lands in the subnormal range relative to the row
    # max.  A row-centred group sum would lose them; the reference (logsumexp
    # over the masked row) keeps them, so this pins the centring choice.
    nn = 40
    rsub = torch.zeros(2, nn, dtype=torch.float64)
    rsub[0, 7] = 185.0          # row max at index 7 (7 % 7 == 0, not group 3)
    rsub[0, 3] = 0.0            # group-3 entries sit 185 below the row max
    rsub[0, 10] = -1.0
    rsub[0, 17] = -2.0
    rsub[1, 7] = 185.0
    rsub[1, 10] = 0.0
    ok &= check_numeric("subnormal group terms",
                        (rsub, torch.arange(nn), torch.tensor([[3], [3]])))

    # Zero rows.
    out = solution.mixed_head(torch.empty(0, 19, dtype=torch.float64),
                              torch.arange(19), torch.empty(0, 1, dtype=torch.int64))
    ok &= record("zero rows -> (0, 2) float64",
                 out.shape == (0, 2) and out.dtype == torch.float64)
    return ok


# --------------------------------------------------------------------------- #
# 5. resources: single-operator forward CPU memory <= 32768 bytes
# --------------------------------------------------------------------------- #
def test_memory():
    ok = True
    ok &= check_memory("memory make(0,0,13)", fixture.make(False, False, 13))
    ok &= check_memory("memory make(0,1,13)", fixture.make(False, True, 13))
    ok &= check_memory("memory make(1,0,13)", fixture.make(True, False, 13))
    ok &= check_memory("memory make(1,1,13)", fixture.make(True, True, 13))
    ok &= check_memory("memory long_row", fixture.long_row())

    big = torch.randn(9, 40009, generator=torch.Generator().manual_seed(7),
                      dtype=torch.float64)
    ok &= check_memory("memory n=40009, m=9 (4x typical)",
                       (big, torch.arange(40009), torch.arange(9)[:, None] * 3))
    return ok


# --------------------------------------------------------------------------- #
# 6. shipped sample from question.json
# --------------------------------------------------------------------------- #
def test_shipped_sample():
    data = fixture.make(False, False, 13)
    got = solution.mixed_head(*data).tolist()
    expected = [
        [6.799494016319394, 0.18333923354440287],
        [7.978433427065894, 0.02031458628705271],
        [10.13683907551319, 0.00266271048783906],
        [6.907101196906411, 0.005978723061138839],
    ]
    ok = len(got) == 5
    worst = 0.0
    for row_g, row_e in zip(got[:4], expected):
        for g, e in zip(row_g, row_e):
            tol = ABS_TOL + REL_TOL * abs(e)
            worst = max(worst, abs(g - e) - tol)
            ok &= abs(g - e) <= tol
    return record("question.json shipped sample (5 rows, first 4 match)",
                  ok, f"slack={-worst:.3e}")


def main():
    print(f"torch {torch.__version__} threads={torch.get_num_threads()} "
          f"python {sys.version.split()[0]}")
    print(f"tolerance |got-ref| <= {ABS_TOL:g} + {REL_TOL:g}*|ref|; "
          f"per-op memory limit {MEM_LIMIT} bytes\n")

    sections = [
        ("numeric: make(A,B,seed) combinations", test_make_combinations),
        ("long_row coverage", test_long_row),
        ("ids: shuffle / sub-batch / arbitrary ids", test_ids_and_shuffle),
        ("robustness variants", test_variants),
        ("resources: per-operator memory", test_memory),
        ("shipped sample", test_shipped_sample),
    ]

    failed_sections = []
    for title, fn in sections:
        print(f"\n== {title} ==")
        try:
            if not fn():
                failed_sections.append(title)
        except Exception:
            traceback.print_exc()
            failed_sections.append(title)

    total = len(_RESULTS)
    passed = sum(1 for _, ok, _ in _RESULTS if ok)
    print(f"\n{passed}/{total} checks passed")
    if failed_sections:
        print("failed sections:", "; ".join(failed_sections))
        return 1
    print("OK: all checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
