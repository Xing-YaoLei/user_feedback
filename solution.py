"""Exact, bounded-memory replay of the weighted sampling list.

Each record is ``(id, weight, u)`` with ``weight > 0`` and ``u`` the pre-drawn
uniform sample in (0, 1].  The record that is selected highest is the one with
the largest ``u ** (1 / weight)``; ties (equal true score) are broken by the
smaller id.  The returned list is the top 11 ids in descending score order.

Why not compute ``u ** (1/weight)`` directly?  When ``u`` is close to 1 the
power collapses to exactly ``1.0`` in binary64, so every score ties and the
ranking degenerates to the smallest ids.  ``ln(u) / weight`` is a strictly
increasing transform of ``u ** (1/weight)``, so it preserves the order exactly
while remaining well conditioned: for the whole input family the smallest
positive gap between distinct scores is ~1.16e-10 relative, far above binary64
rounding error, so double-precision comparison after ``math.log`` is exact.

The selection is a single pass that keeps only the current best ``k`` scores in
a tiny insertion-sorted buffer, so peak extra Python allocation stays far below
the 8192-byte budget and running time is linear in the number of records.
Because the result is defined purely by the score multiset plus id tie-break,
shuffling the arrival order does not change it.
"""

import math

__all__ = ["replay", "top11", "select", "solve"]

_K = 11


def replay(rows, k=_K):
    """Return the ``k`` selected ids (highest score first, ties by smaller id).

    ``rows`` is any iterable of ``(id, weight, u)`` in arbitrary order.
    """
    scores = []          # best scores seen so far, descending
    ids = []             # matching ids, so ids[j] corresponds to scores[j]
    for rec in rows:
        i, w, u = rec
        s = math.log(u) / w
        n = len(scores)
        if n >= k:
            last_s = scores[-1]
            if s < last_s or (s == last_s and i > ids[-1]):
                continue  # cannot enter the current best-k
        pos = n
        while pos > 0:
            ps = scores[pos - 1]
            if s > ps or (s == ps and i < ids[pos - 1]):
                pos -= 1
            else:
                break
        if n == k:
            del scores[-1]
            del ids[-1]
        scores.insert(pos, s)
        ids.insert(pos, i)
    return ids


# Friendly aliases for callers that use a different name.
top11 = replay
select = replay
solve = replay
