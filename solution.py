"""Fast rank-histogram mass assignment (AI-20261211-S24).

Model
-----
Each weighted observation ``(lo, hi, w)`` says only that the true rank lies
somewhere in the *closed* interval ``[lo, hi]`` and that all ranks in it are
equally likely.  Its weight is therefore split uniformly:

    every slot k in [lo, hi] receives  w / (hi - lo + 1)

Both endpoints take part in the split, and a single-slot interval
(``hi == lo``) puts the whole weight on that one slot.  The returned array is
the total mass per rank slot, summed over the whole batch (47000 observations,
73 slots by default).

Method
------
The naive loop touches every slot of every interval: O(n * mean_length) work,
which is what the reference does (~23 ms for the full batch).  Here the same
quantity is computed with a difference array,

    delta[lo] += v ;  delta[hi + 1] -= v ;  mass = cumsum(delta)[:bins]

so the cost is O(n) instead of O(n * mean_length).

To remove float drift and to reproduce exact zeros on slots that no observation
covers, the split values are carried as integers on a common denominator
``D = lcm(interval lengths in the batch)``:

    delta[lo] += w * (D // len) ;  delta[hi+1] -= w * (D // len) ;
    mass = cumsum(delta)[:bins] / D

Every partial sum is an integer below ``2**53`` and therefore exact in float64,
so the single final division by ``D`` is the only rounding step.  Slots nobody
covers stay at exactly ``0.0`` -- important because a relative-error check is
meaningless against a reference zero and any tiny positive residue would fail.

If the exact-integer regime is unavailable (non-integer weights, or a
denominator / scaled total too large to stay exact) the code falls back to
plain float division plus a coverage mask that forces unresolved slots to exact
zero.
"""

from __future__ import annotations

import math

import numpy as np

# Largest magnitude up to which integer-valued float64 sums are exact.
_EXACT_LIMIT = 1 << 53

__all__ = ["mass", "run", "bins_default"]


def bins_default(hi) -> int:
    """Number of rank slots implied by the input batch (``max(hi) + 1``)."""
    return int(np.max(hi)) + 1 if np.size(hi) else 0


# Cache of common-denominator lookup tables, keyed by the largest interval
# length in a batch.  ``_LUT[maxlen]`` is (denominator, mult) where
# ``mult[L] == denominator // L`` for every L <= maxlen.
_LUT_CACHE: dict[int, tuple[int, np.ndarray]] = {}


def _lookup(maxlen: int):
    """Return ``(denominator, mult)`` for lengths ``1..maxlen``.

    ``denominator`` is ``lcm(1..maxlen)``.  Returns ``None`` when that
    denominator is too large to keep scaled products exact.
    """
    hit = _LUT_CACHE.get(maxlen)
    if hit is not None:
        return hit
    denom = 1
    for length in range(2, maxlen + 1):
        denom = math.lcm(denom, length)
        if denom > _EXACT_LIMIT:          # cannot stay exact; give up early
            _LUT_CACHE[maxlen] = None
            return None
    mult = np.ones(maxlen + 1, dtype=np.int64)   # mult[0] is never used
    for length in range(1, maxlen + 1):
        mult[length] = denom // length
    _LUT_CACHE[maxlen] = (denom, mult)
    return _LUT_CACHE[maxlen]


def mass(lo, hi, weight, bins=None):
    """Per-slot total mass of weighted, uniformly-split rank intervals.

    Parameters
    ----------
    lo, hi : array_like of int
        Closed rank interval ``[lo[i], hi[i]]`` of observation ``i``.
    weight : array_like of int or float
        Weight of observation ``i``; split evenly over ``hi[i] - lo[i] + 1``
        slots.
    bins : int, optional
        Number of rank slots in the output.  Defaults to ``max(hi) + 1``.

    Returns
    -------
    numpy.ndarray of float64, shape ``(bins,)``
    """
    lo = np.asarray(lo)
    hi = np.asarray(hi)
    weight = np.asarray(weight)
    bins = int(bins_default(hi) if bins is None else bins)

    if lo.size == 0 or bins <= 0:
        return np.zeros(max(bins, 0), dtype=np.float64)

    length = hi - lo + 1                       # closed interval -> +1
    end = hi + 1                               # exclusive end for the sweep

    # Keep observations that land inside the requested output and carry weight.
    keep = (length > 0) & (weight != 0) & (lo < bins) & (end > lo)
    if not keep.all():
        lo = lo[keep]
        end = end[keep]
        length = length[keep]
        weight = weight[keep]
    if lo.size == 0:
        return np.zeros(bins, dtype=np.float64)

    # Clamp the sweep to the output window so bincount indices stay in bounds.
    # ``length`` is left untouched: the mass is still spread over the full
    # interval, only the part falling outside the requested slots is dropped.
    lo_idx = np.maximum(lo, 0).astype(np.intp, copy=False)
    end_idx = np.minimum(end, bins).astype(np.intp, copy=False)

    is_int = weight.dtype.kind in "iu"

    if is_int:
        maxlen = int(length.max())
        table = _lookup(maxlen)
        if table is not None:
            denom, mult = table
            # Bound the scaled total *before* multiplying so int64 cannot wrap;
            # every partial sum is below this bound, hence exact in float64.
            if float(np.abs(weight).sum()) * float(denom) <= _EXACT_LIMIT:
                scaled = weight.astype(np.int64) * mult[length]
                delta = (np.bincount(lo_idx, weights=scaled, minlength=bins + 1)
                         - np.bincount(end_idx, weights=scaled, minlength=bins + 1))
                return np.cumsum(delta)[:bins] / float(denom)

    # Fallback: float split + coverage mask for exact zeros.
    value = weight.astype(np.float64) / length.astype(np.float64)
    delta = (np.bincount(lo_idx, weights=value, minlength=bins + 1)
             - np.bincount(end_idx, weights=value, minlength=bins + 1))
    result = np.cumsum(delta)[:bins]
    hits = (np.bincount(lo_idx, minlength=bins + 1)
            - np.bincount(end_idx, minlength=bins + 1))
    return np.where(np.cumsum(hits)[:bins] > 0, result, 0.0)


def run(data):
    """Entry point mirroring the sample-generator payload.

    ``data`` is the mapping from ``fixture`` with keys ``lo``, ``hi``,
    ``weight`` and optionally ``bins``.
    """
    return mass(data["lo"], data["hi"], data["weight"], data.get("bins"))
