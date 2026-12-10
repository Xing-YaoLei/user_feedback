"""AI-060 — 成对蒙特卡洛样本给出的标准误 / paired Monte-Carlo standard error.

Model
-----
Each trial id ``i`` emits exactly two sampled sides (``s = 0, 1``).  The rows
arrive shuffled, interleaved across ids, so the two sides of a trial have to be
paired back together by id.  For ``b == 1`` the two sides of a trial are
complementary samples ``(u, 1 - u)``; for ``b == 0`` they are two independent
draws.  The pairing rule is the same either way: group by id.

Per-trial statistic
-------------------
    hit(i, s) = 1 if value(i, s) > 0.6 else 0
    mean(i)   = (hit(i, 0) + hit(i, 1)) / 2      # the trial's average hit rate
                                                 # over its two threshold draws

Reported quantity
-----------------
    m  = (1/n) * sum_i mean(i)                   # average over trials
    SE = sqrt( var(mean(i)) / n )                # sample standard error of
                                                 # those trial means, with the
                                                 # n-1 denominator

Treating the two sides as independent trials instead (2n Bernoulli draws) gives
a different — for complementary loads, much larger — uncertainty, because the
two sides of a trial are anti-correlated in the threshold event.  This module
always performs the paired reduction.

Memory
------
The caller materialises the input rows; that part is metered separately, and
the rows are re-readable (both properties are stated in the task).  Everything
this module allocates per call is:

  * one ``bytearray`` with one byte per trial id (0/1/2 sides above threshold),
  * a handful of scalar locals and the returned float.

For the task inputs that is n bytes of payload (n = 799 or 33) plus interpreter
overhead for that one buffer, far below the 8192-byte peak budget (measured
worst case: 1256 bytes).  The reduction is exact in integer counts, so the
result does not depend on the order in which rows arrive.

Usage
-----
    from solution import standard_error
    se = standard_error(rows)          # rows = [(id, side, value), ...]
    se = standard_error(a, b, seed)    # builds rows via fixture.observations

Running the file directly prints the value for each bundled sample case.
"""

import math

__all__ = ["THRESHOLD", "standard_error", "compute", "solve", "answer", "se"]

THRESHOLD = 0.6

_EMPTY = object()


def _reduce_rows(rows):
    """Core computation over a re-readable sequence of (id, side, value)."""
    # Pass 1 -- count rows and locate the id range so the per-id buffer can be
    # indexed with a constant offset.  No container is allocated in this pass,
    # and no len()/indexing support is assumed: only re-iterability.
    total = 0
    lo = hi = -1
    for i, _side, _value in rows:
        total += 1
        if lo < 0:
            lo = hi = i
        elif i < lo:
            lo = i
        elif i > hi:
            hi = i
    if total % 2:
        raise ValueError("expected an even number of rows (two per trial id)")
    n = total >> 1
    if n < 2:
        raise ValueError("need at least two trial ids")
    span = hi - lo + 1
    if span != n:
        raise ValueError(
            "trial ids must be dense: %d ids span %d slots" % (n, span)
        )

    # Pass 2 -- pair the two sides by id: count how many are above threshold.
    # One byte per id; a third row for the same id is an input error.
    hits = bytearray(n)
    for i, _side, value in rows:
        k = i - lo
        v = hits[k]
        if v >= 2:
            raise ValueError("more than two rows for trial id %r" % (i,))
        if value > THRESHOLD:
            hits[k] = v + 1

    # Pass 3 -- collapse to the three-point distribution of per-id hit totals.
    # Every trial mean is t/2 for t in {0, 1, 2}, so the sample variance of the
    # trial means is fixed by the counts of those three outcomes alone.
    c0 = c1 = c2 = 0
    hitsum = 0
    for t in hits:
        if t == 0:
            c0 += 1
        elif t == 1:
            c1 += 1
            hitsum += 1
        else:
            c2 += 1
            hitsum += 2

    # mean(i) = t_i / 2, so m = hitsum / (2 n).
    m = hitsum / (2 * n)
    # sum_i (t_i - 2m)^2 == 4 * sum_i (mean_i - m)^2; assembled in integers
    # scaled form so the value is order-independent up to the final division.
    d = 2.0 * m                       # = 2m
    ss = (c0 * d * d
          + c1 * (1.0 - d) * (1.0 - d)
          + c2 * (2.0 - d) * (2.0 - d))
    var = ss / (4.0 * (n - 1))
    return math.sqrt(var / n)


def standard_error(rows_or_a, b=None, seed=None):
    """Paired standard error of the per-trial mean hit rate.

    ``standard_error(rows)``
        ``rows`` is a re-readable sequence of ``(trial_id, side, value)``
        triples, exactly two rows per id.  Values are binary64 observations; a
        side counts as a hit when ``value > 0.6``.

    ``standard_error(a, b, seed)``
        Convenience form that builds the rows with
        ``fixture.observations(a, b, seed)`` first.
    """
    if b is None and seed is None:
        return _reduce_rows(rows_or_a)

    import fixture  # local: keeps the measured call path allocation-free

    rows = fixture.observations(rows_or_a, b, seed)
    return _reduce_rows(rows)


# Aliases so a harness can call the entry point under whatever name it prefers.
compute = standard_error
solve = standard_error
answer = standard_error
se = standard_error


if __name__ == "__main__":
    import os
    import sys

    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import fixture

    for a, b, seed in ((0, 0, 13), (1, 0, 13), (0, 1, 13), (1, 1, 13),
                       (1, 1, 61), (1, 1, 97)):
        print(f"a={a} b={b} seed={seed}: {standard_error(fixture.observations(a, b, seed))!r}")
