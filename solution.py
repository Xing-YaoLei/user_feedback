"""Fast, exact batch calibration lookup for AI-20261211-B04.

Problem
-------
Every row carries ``t`` unordered calibration points ``(knots[i, j], vals[i, j])``
and asks for the calibrated value at ``q = target[i, :]`` query points.

The per-row reference in ``B04.py`` is::

    d = dict(zip(k, z))                       # last arrival wins on duplicate knots
    keys = sorted(d)                          # unique knot positions, ascending
    d[max((x for x in keys if x <= q),
          default=keys[0])]                   # step function, extended to the left

i.e. three rules:

1. **Last update wins** — when the same knot position appears several times in a
   row, the value that arrives last (highest column index) is the valid one.
2. **Step carry-forward** — between two calibrated positions a query takes the
   value of the greatest knot position not greater than the query point.
3. **Left extension** — a query left of every calibrated position takes the
   value at that row's earliest (smallest) calibrated position.

Why this is exact
-----------------
All inputs are small integers and every operation below is an integer operation,
so there is no floating point anywhere and the output is bit-identical to the
reference tensor (int64).

Why this is fast
----------------
The reference walks all ``n`` rows in Python, building a dict and sorting it per
row (421 rows here).  The whole batch is instead handled by vectorised tensor
ops, with no Python-level per-row work:

* one stable ``argsort`` orders the knots of every row at once — stability makes
  equal knots keep arrival order, so the *last* occurrence in sorted order is
  exactly the last-arriving value, which is the one we retain;
* one equality pass marks repeated knots, a cumulative sum compacts the unique
  ``(position, value)`` pairs, and two ``scatter_`` calls materialise them;
* one batched ``searchsorted`` (``right=True``) answers every query of every
  row in a single call.  The insertion index minus one is the greatest
  calibrated position not exceeding the query; the lower clamp reproduces the
  left-extension rule and the upper clamp reproduces carry-forward past the
  rightmost knot.
"""

from __future__ import annotations

import torch

torch.set_num_threads(1)

__all__ = ["calibrate", "make_solver"]


def calibrate(knots: torch.Tensor, vals: torch.Tensor, target: torch.Tensor) -> torch.Tensor:
    """Return the calibrated value at every query point, for every row.

    Parameters
    ----------
    knots  : (n, t) integer tensor of calibration positions (unordered, may repeat).
    vals   : (n, t) integer tensor of values arriving together with ``knots``;
             on a repeated position the last column's value is the valid one.
    target : (n, q) integer tensor of query positions.

    Returns
    -------
    (n, q) int64 tensor.  Each entry is the value at the greatest calibrated
    position not exceeding the query, or the earliest position's value when the
    query is left of every calibrated position in that row.
    """
    knots = torch.as_tensor(knots)
    vals = torch.as_tensor(vals)
    target = torch.as_tensor(target)

    n, t = knots.shape
    q = target.shape[1]

    # --- order every row's knots by position, keeping arrival order on ties ---
    order = torch.argsort(knots, dim=1, stable=True)
    sk = torch.gather(knots, 1, order)
    sv = torch.gather(vals, 1, order)

    # --- retain the last occurrence of each repeated position -----------------
    # A sorted column is kept when it differs from the column *to its right*;
    # within a run of equal knots the last column is therefore the only survivor.
    # Stability makes that last column the last-arriving value, exactly matching
    # ``dict(zip(knots, vals))`` where later pairs overwrite earlier ones.
    keep = torch.ones_like(sk, dtype=torch.bool)
    if t > 1:
        keep[:, :-1] = sk[:, :-1] != sk[:, 1:]

    # --- compact unique pairs toward the left of each row ----------------------
    # Kept columns scatter to their kept rank; dropped columns are redirected to
    # an extra dummy slot (index ``t``) that is never read or searched, so their
    # stale values cannot collide with a kept slot.  Each kept slot then receives
    # exactly one write, making the result fully deterministic.
    rank = torch.cumsum(keep, dim=1) - 1
    dummy = torch.full_like(rank, t)
    pos = torch.where(keep, rank, dummy)
    uk = torch.zeros((n, t + 1), dtype=sk.dtype, device=sk.device)
    uv = torch.zeros((n, t + 1), dtype=sv.dtype, device=sv.device)
    uk.scatter_(1, pos, sk)
    uv.scatter_(1, pos, sv)
    uk = uk[:, :t].contiguous()
    uv = uv[:, :t].contiguous()

    # --- pad the unused tail with a key above every query ----------------------
    # Padding values are never gathered; only the key order matters to
    # searchsorted.  The sentinel is derived from the data, not a hard-coded
    # constant, so it stays valid for arbitrary integer inputs.
    counts = keep.sum(dim=1, keepdim=True)                       # (n, 1)
    cols = torch.arange(t, device=sk.device)
    tail = cols >= counts
    sentinel = int(target.max()) + 1
    uk = uk.masked_scatter(tail, torch.full((int(tail.sum()),), sentinel,
                                            dtype=uk.dtype, device=uk.device))

    # --- answer every query in one batched binary search -----------------------
    # ``right=True`` returns the first slot whose key is strictly greater than
    # the query, so ins-1 is exactly the greatest calibrated position not
    # exceeding the query (an exact match is included).  Clamping the lower end
    # at 0 reproduces the left-of-all rule (earliest position's value); clamping
    # the upper end at each row's last real slot reproduces carry-forward past
    # the rightmost knot.
    ins = torch.searchsorted(uk, target, right=True)
    slot = (ins - 1).clamp(min=0)
    last_real = (counts - 1).expand(-1, q)
    idx = torch.minimum(slot, last_real)
    return torch.gather(uv, 1, idx).to(torch.int64)


def make_solver(meta: dict):
    """Adapt a ``B04.fixture`` metadata dict into a zero-argument callable.

    The returned callable is directly usable with ``B04.summarize`` and starts
    from already-materialised inputs, so timing covers preparation (sorting,
    compaction) and result assembly, matching the acceptance measurement.
    """
    knots = meta["knots"]
    vals = meta["vals"]
    target = meta["target"]

    def run() -> torch.Tensor:
        return calibrate(knots, vals, target)

    return run
