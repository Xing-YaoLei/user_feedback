"""Fast, exact solver for AI-20261211-B18.

Problem
-------
850 scheduling requests, each carrying a share weight row ``A[i]`` and an integer
slot budget ``k[i]``.  Each slot is granted to exactly one candidate.  A candidate
receives ``floor(ideal share)`` or that plus one; the leftover slots go to the
candidates with the largest fractional part, ties broken by the smaller business
id.  Row totals must equal ``k[i]`` and every item must be floor/floor+1.

Rule, per row ``i`` with ``d = sum(A[i])``
------------------------------------------
    floor_j = A[i][j] * k[i] // d
    rem_j   = A[i][j] * k[i] %  d          # exact fractional part, scaled by d
    r       = k[i] - sum(floor_j)          # number of leftover slots
    give +1 to the top-``r`` columns ordered by (rem desc, business-id asc)

``rem`` is the numerator of the fractional part over the common denominator ``d``,
so comparing ``rem`` is exactly comparing the ideal fractional parts; no float is
involved anywhere, hence the result is bit-identical to the per-row reference.

Why it is fast
--------------
The reference loops over 850 rows in Python and sorts a list per row.  Here the
whole (n, m) problem is handled with a handful of vectorised NumPy ops: one
multiply, one floor-divide, one modular reduction, one row-wise argsort and one
scatter.  Work scales as O(n*m log m) but with zero Python-level per-row overhead.

Business-id tie-break
---------------------
``ids`` is a permutation of ``0..m-1`` in the fixture but may contain duplicates or
negative values in general input, so a column *index* tie-break is wrong.  We first
map each column to its rank in ascending business-id order (stable, so duplicates
keep column order exactly like Python's ``sorted``), then fold ``(rem, id_rank)``
into a single injective integer key ``rem * m + (m - 1 - id_rank)``.  Sorting that
key descending yields rem-descending with id-ascending ties in one pass.
"""

from __future__ import annotations

import numpy as np

__all__ = ["solve", "make_solver"]


def _as_array(x) -> np.ndarray:
    """View a torch tensor / list / ndarray as an int64 NumPy array without copying
    when the source is already a contiguous int64 NumPy array."""
    if isinstance(x, np.ndarray):
        return x.astype(np.int64, copy=False)
    # torch tensors and array-likes expose __array__; np.asarray shares memory for
    # CPU torch tensors of matching dtype.
    return np.asarray(x, dtype=np.int64)


def solve(A, ids, targets) -> np.ndarray:
    """Return the (n, m) int64 slot assignment.

    Parameters
    ----------
    A : (n, m) share weights, non-negative integers, each row summing to > 0
    ids : (m,) business ids; smaller id wins a fractional-part tie
    targets : (n,) or (n, 1) integer slot budgets k
    """
    a = _as_array(A)
    if a.ndim != 2:
        raise ValueError(f"A must be 2-D, got shape {a.shape}")
    n, m = a.shape
    if m == 0 or n == 0:
        return np.zeros((n, m), dtype=np.int64)

    bid = _as_array(ids).reshape(-1)
    if bid.shape[0] != m:
        raise ValueError(f"ids length {bid.shape[0]} != candidate count {m}")
    kv = _as_array(targets).reshape(n)

    # --- exact integer shares -------------------------------------------------
    d = a.sum(axis=1)                                   # (n,)
    num = a * kv[:, None]                               # (n, m) <= 15*120*... fits int64
    fl = num // d[:, None]                              # floors
    rem = num - fl * d[:, None]                         # scaled fractional part
    r = kv - fl.sum(axis=1)                             # leftover slots per row

    # --- ordering key: (rem desc, business id asc) ----------------------------
    id_rank = np.empty(m, dtype=np.int64)
    id_rank[np.argsort(bid, kind="stable")] = np.arange(m, dtype=np.int64)
    key = rem * m + (m - 1 - id_rank)[None, :]          # injective per row
    order = np.argsort(-key, axis=1, kind="stable")     # best-first column indices

    # --- award the leftover slots --------------------------------------------
    maxr = int(r.max()) if n else 0
    if maxr > 0:
        maxr = min(maxr, m)
        take = np.arange(maxr, dtype=np.int64)[None, :] < r[:, None]   # (n, maxr)
        mask = np.zeros((n, m), dtype=bool)
        np.put_along_axis(mask, order[:, :maxr], take, axis=1)
        fl = fl + mask
    return fl


def make_solver(meta):
    """Adapt a ``B18.fixture`` metadata dict into a zero-argument callable.

    The returned callable is directly usable with ``B18.summarize`` and starts from
    already-materialised inputs, so timing covers preparation and result assembly.
    """
    A = meta["A"]
    ids = meta["ids"]
    targets = meta["targets"]

    def run() -> np.ndarray:
        return solve(A, ids, targets)

    return run
