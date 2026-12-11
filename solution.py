"""AI-20261211-S28 — exact two-sided sign-flip test for paired differences.

Problem (verbatim intent of the User Prompt)
-------------------------------------------
There are 22 integer paired differences.  Keep the magnitude ``a_i`` of each
difference, independently flip every sign (``eps_i in {+1, -1}``) and run the
two-sided exact test:

    p = # { eps in {+1,-1}^n : |sum_i eps_i * a_i| >= |observed| } / 2**n

Outcomes equal to the observed absolute total count as reaching the threshold
(``>=``, not ``>``).  A zero magnitude is still a paired coordinate: both of
its signs (``+0`` and ``-0``) are distinct points of the sample space, so a
zero entry contributes a factor of 2 to the multiplicity even though it does
not move the sum.

The shipped baseline ``S28.py`` materialises all ``2**n`` signed sums with
``np.r_`` doubling and counts with ``np.count_nonzero``.  Its result is the
Python float ``count / 2**n``.  Because the denominator is a power of two and
``count <= 2**n``, that division is exactly representable in float64; this
module computes the identical integer count with a subset-sum dynamic program
and performs the same single float division, so the returned probability is
bit-for-bit identical to the reference.

Correctness argument
--------------------
Let ``S = sum_i a_i`` and let ``B`` be the set of indices whose sign is
flipped to negative.  The signed total of the sign vector is
``y = S - 2 * sum_{i in B} a_i``.  A 0/1 subset-sum DP over the nonzero
magnitudes counts, with exact integer multiplicity, how many subsets have each
sum ``s``.  Zero-magnitude coordinates never change ``s`` or ``y`` but each
has two distinct sign choices; with ``z`` zero entries every qualifying
nonzero subset expands by exactly ``2**z`` sample points.  Summing the
multiplicities for which ``|S - 2s| >= T`` (``T = |observed|``) therefore
gives exactly the reference count over all ``2**n`` sign vectors, including
all duplicated zero outcomes.
"""

from __future__ import annotations

import argparse
import json
import os
from statistics import median
from time import perf_counter_ns
from typing import Sequence, Tuple

__all__ = [
    "qualifying_count",
    "exact_pvalue",
    "sign_flip_pvalue",
    "solve",
    "pvalue_result",
    "fixture_case",
    "main",
]

# The shipped generator bounds every magnitude by 16 with n=22, so the dense
# table has at most 353 entries.  Above this total we switch to a sparse
# sum->multiplicity dict so arbitrary large integer amplitudes (review probes
# with 10**12-scale readings) cannot trigger a huge allocation.
_DENSE_SUM_LIMIT = 5_000_000


def _magnitudes(a: Sequence[int]) -> list[int]:
    """Return non-negative integer magnitudes (the prompt keeps each amplitude)."""
    return [abs(int(x)) for x in a]


def _subset_sum_entries(weights: Sequence[int]):
    """Return ``(total, entries)`` where ``entries`` yields ``(sum, multiplicity)``.

    The entries enumerate all subsets of ``weights`` with exact integer
    multiplicities.  Uses a dense descending 0/1 DP when the sum range is small
    and a sparse dict DP otherwise; both implement the same recurrence and
    preserve repeated weights as distinct items.
    """
    total = sum(weights)
    if total <= _DENSE_SUM_LIMIT:
        dp = [0] * (total + 1)
        dp[0] = 1
        reached = 0
        for x in weights:
            for s in range(reached, -1, -1):
                dp[s + x] += dp[s]
            reached += x
        return total, ((s, ways) for s, ways in enumerate(dp) if ways)

    dp: dict[int, int] = {0: 1}
    for x in weights:
        nxt = dict(dp)  # subsets that exclude this item
        for s, ways in dp.items():  # old table only -> 0/1 update
            nxt[s + x] = nxt.get(s + x, 0) + ways
        dp = nxt
    return total, dp.items()


def qualifying_count(a: Sequence[int], observed: int) -> Tuple[int, int]:
    """Return ``(C, n)`` where ``C`` is the exact number of qualifying sign vectors.

    ``C`` counts all ``2**n`` sign assignments, including the two distinct
    signs of every zero-magnitude coordinate.
    """
    mags = _magnitudes(a)
    n = len(mags)
    threshold = abs(int(observed))

    zero_count = 0
    weights: list[int] = []
    for x in mags:
        if x == 0:
            zero_count += 1
        else:
            weights.append(x)

    total, entries = _subset_sum_entries(weights)

    # y = total - 2*s is the signed total when the subset of sum s is negated.
    qualifying_nonzero = 0
    for s, ways in entries:
        if abs(total - 2 * s) >= threshold:
            qualifying_nonzero += ways

    # Each zero coordinate has two distinct signs in the sample space.
    count = qualifying_nonzero << zero_count
    return count, n


def exact_pvalue(a: Sequence[int], observed: int) -> float:
    """Bit-exact two-sided exact p-value, i.e. ``C / 2**n`` as a Python float.

    This is the same float operation as the reference's
    ``np.count_nonzero(...) / 2 ** n`` and yields identical bits.
    """
    count, n = qualifying_count(a, observed)
    return count / (1 << n)


# Descriptive alias used by callers that think in terms of the sign-flip test.
def sign_flip_pvalue(a: Sequence[int], observed: int) -> float:
    return exact_pvalue(a, observed)


def solve(a: Sequence[int], observed: int) -> float:
    """Convenience entry point: the probability as a Python float."""
    return exact_pvalue(a, observed)


def pvalue_result(a: Sequence[int], observed: int) -> list[float]:
    """Return the one-element result list in the same shape as ``S28.ref()``."""
    return [exact_pvalue(a, observed)]


def fixture_case(seed: int = 17, tier: int = 1):
    """Replay the shipped ``S28.fixture`` input with the identical RNG draw order.

    Returns ``(a, observed, n)`` where ``a`` is the magnitude array and
    ``observed`` is the signed total generated by the fixture.  The core solver
    itself is stdlib-only; NumPy is imported lazily so importing this module
    (e.g. from ``run_tests.py``) stays light.
    """
    import numpy as np

    n = 12 if not tier else 22
    rng = np.random.default_rng(seed)
    a = rng.integers(0, 17, n)
    observed = int(np.sum(a * np.where(rng.random(n) > 0.7, -1, 1)))
    return a, observed, n


def _timed_median(fn, repeats: int) -> Tuple[object, float]:
    readings = []
    out = None
    for _ in range(repeats):
        start = perf_counter_ns()
        out = fn()
        readings.append((perf_counter_ns() - start) / 1e6)
    return out, median(readings)


def main(argv: Sequence[str] | None = None) -> int:
    """CLI mirroring ``S28.py`` usage: ``python solution.py [tier] [seed]``."""
    p = argparse.ArgumentParser(description="Fast bit-exact S28 sign-flip test")
    p.add_argument("tier", type=int, choices=(0, 1, 2), nargs="?", default=1)
    p.add_argument("seed", type=int, nargs="?", default=17)
    p.add_argument("--repeats", type=int, default=21)
    args = p.parse_args(argv)

    a, observed, n = fixture_case(args.seed, args.tier)
    # One untimed warm-up (also exercises any first-call allocation).
    pvalue_result(a, observed)
    result, sol_ms = _timed_median(lambda: pvalue_result(a, observed), args.repeats)
    print(
        json.dumps(
            dict(
                shape=[1],
                values=result,
                n=n,
                observed=observed,
                solution_ms=sol_ms,
            ),
            ensure_ascii=False,
            allow_nan=False,
        )
    )
    return 0


if __name__ == "__main__":
    # Keep any BLAS/OpenMP pools single-threaded if NumPy is pulled in by the
    # fixture replay; the solver itself never uses NumPy.
    for _v in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS",
               "NUMEXPR_NUM_THREADS", "VECLIB_MAXIMUM_THREADS"):
        os.environ.setdefault(_v, "1")
    raise SystemExit(main())
