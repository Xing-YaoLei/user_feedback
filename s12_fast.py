"""Exact weighted quantiles over integer scores and non-negative integer weights.

Definition (matches the reference in S12.py):
    for a rational threshold u/v (0 < u <= v), the quantile score is the
    smallest score z such that the cumulative weight at z satisfies
        cumulative(z) * v >= total_weight * u
    i.e. cumulative(z) >= ceil(total_weight * u / v).

All comparisons are exact integer comparisons.  Three code paths:

1. Dense score range, int64-safe total: bincount indexing with np.add.at
   accumulation in int64, then cumsum/searchsorted.  Every grouped sum is
   an exact int64 integer.
2. Sparse score range, int64-safe total: stable sort + reduceat, again all
   arithmetic in int64.
3. Total weight beyond int64: pure-Python arbitrary-precision fallback
   (correctness over speed outside the advertised input regime).

A float64 bincount fast lane is additionally used when every partial sum
is an integer below 2**53, where float64 addition is bit-for-bit exact.
"""

from __future__ import annotations

import numpy as np

THRESHOLDS = ((1, 2), (1, 3), (99, 100), (9, 10), (14, 17))

_FLOAT_EXACT_LIMIT = 1 << 53      # integers below this are exact in float64
_SPAN_LIMIT = 4_000_000           # max score span for the dense paths


def weighted_quantile_scores(x, w, thresholds=THRESHOLDS):
    """Return the weighted quantile score for each (u, v) threshold.

    Parameters
    ----------
    x : array_like, 1-D, integer scores.
    w : array_like, 1-D, non-negative integer weights, same length as x.
    thresholds : iterable of (u, v) pairs with 0 < u <= v.

    Returns
    -------
    list[int] : one score per threshold, exactly as defined above.
    """
    x = np.ascontiguousarray(x, dtype=np.int64)
    w = np.ascontiguousarray(w, dtype=np.int64)
    if x.ndim != 1 or w.shape != x.shape:
        raise ValueError("x and w must be 1-D arrays of equal length")
    n = x.shape[0]
    if n == 0:
        raise ValueError("input must contain at least one record")
    if np.any(w < 0):
        raise ValueError("weights must be non-negative integers")

    xmin = int(x.min())
    xmax = int(x.max())
    span = xmax - xmin

    # Exact total: non-negative int64 sum wraps negative on overflow.
    total_i64 = int(w.sum(dtype=np.int64))
    if total_i64 < 0:
        int64_safe = False
        total = int(np.sum(w, dtype=object))
    else:
        int64_safe = True
        total = total_i64

    if total == 0:
        # All weights zero: 0*v >= 0*u holds at the smallest observed score.
        return [xmin for _ in thresholds]

    # ---- Dense paths ------------------------------------------------------
    if span <= _SPAN_LIMIT and int64_safe:
        shifted = x - xmin

        if total < _FLOAT_EXACT_LIMIT:
            # Every partial sum is an integer < 2**53: float64 adds and the
            # searchsorted comparisons are bit-for-bit exact.
            cumulative = np.cumsum(
                np.bincount(shifted, weights=w, minlength=span + 1))
            total_exact = int(cumulative[-1])
            out = []
            for u, v in thresholds:
                need = float((total_exact * u + v - 1) // v)
                idx = int(np.searchsorted(cumulative, need, side="left"))
                out.append(xmin + idx)
            return out

        # Exact integer lane: bincount only supplies the dense index mapping;
        # weights are accumulated with int64 scatter-add.
        group_sums = np.zeros(span + 1, dtype=np.int64)
        np.add.at(group_sums, shifted, w)
        cumulative = np.cumsum(group_sums)  # exact int64 (total is int64-safe)
        out = []
        for u, v in thresholds:
            need = (total * u + v - 1) // v
            idx = int(np.searchsorted(cumulative, need, side="left"))
            out.append(xmin + idx)
        return out

    # ---- Sparse int64 path ------------------------------------------------
    if int64_safe:
        order = np.argsort(x, kind="stable")
        xs = x[order]
        ws = w[order]
        changed = np.ones(n, dtype=bool)
        np.not_equal(xs[1:], xs[:-1], out=changed[1:])
        starts = np.flatnonzero(changed)
        group_sums = np.add.reduceat(ws, starts)      # exact int64
        values = xs[starts]
        cumulative = np.cumsum(group_sums)
        out = []
        for u, v in thresholds:
            need = (total * u + v - 1) // v
            idx = int(np.searchsorted(cumulative, need, side="left"))
            out.append(int(values[idx]))
        return out

    # ---- Arbitrary-precision fallback -------------------------------------
    totals: dict[int, int] = {}
    for zi, wi in zip(x.tolist(), w.tolist()):
        if wi:
            totals[zi] = totals.get(zi, 0) + int(wi)
    items = sorted(totals.items())
    out = []
    for u, v in thresholds:
        mass = 0
        for z, c in items:
            mass += c
            if mass * v >= total * u:
                out.append(z)
                break
    return out
