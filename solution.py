"""AI-058 -- streaming classic (unsplit, untransformed) R-hat monitor.

Scenario
--------
Four equally long chains arrive interleaved.  Each chain has tiny internal
jitter, the whole group shares one large common offset, and the chains keep a
small difference between their means.  The monitor reports the classic
Gelman-Rubin R-hat, unsplit and without any rank transform.  After the initial
archive there are seven further batches of corrections, each correction given
as ``(index, old_observation, new_observation)``; every batch takes effect
atomically and produces one publication.

Constraints honoured here
-------------------------
* One archive pass.  Observations are consumed exactly once and never
  revisited; a correction is folded in from its own ``old``/``new`` values.
* Tiny working set.  Only a sufficient statistic per chain is kept, so the
  transient allocation of the whole call stays far below 8192 bytes.

Algorithm
---------
All sums are taken on deviations from a single fixed origin ``c`` (the first
archived observation).  With a large shared offset this keeps every summand
small and makes plain binary64 arithmetic accurate to ~1e-16 relative, which is
six orders of magnitude tighter than the required 1e-7.

Per chain ``k`` the retained triple is

    n_k,  S1_k = sum(x - c),  S2_k = sum((x - c)^2)

maintained incrementally with Neumaier compensation.  A correction touches
only its own chain and needs no history:

    S1_k += (new - c) - (old - c)
    S2_k += (new - c)^2 - (old - c)^2

The published statistic is

    var_k       = (S2_k - S1_k^2 / n_k) / (n_k - 1)
    W           = (1/m) * sum_k var_k
    mean_bar    = (1/m) * sum_k S1_k / n_k
    B           = n / (m - 1) * sum_k (S1_k/n_k - mean_bar)^2
    var_hat     = (n - 1)/n * W + B/n
    R-hat       = sqrt(var_hat / W)

with ``n`` the common chain length and ``m`` the number of chains.

Standard library only.  Python 3.11.
"""

import math
from array import array

__all__ = ["RhatMonitor", "run"]


class RevisionError(ValueError):
    """Raised for a correction that cannot be applied to the current state."""


class RhatMonitor:
    """Online classic R-hat over interleaved chains.

    The object holds one sufficient triple per chain and nothing else, so it
    never needs to look back at the archived observations.
    """

    __slots__ = ("_origin", "_slot", "_cnt", "_s1", "_s2", "_z1", "_z2")

    def __init__(self):
        self._origin = 0.0
        self._slot = {}          # chain label -> compact slot index
        self._cnt = array("q")   # sample count per chain
        self._s1 = array("d")    # sum(x - origin)
        self._s2 = array("d")    # sum((x - origin)^2)
        self._z1 = array("d")    # Neumaier compensation for _s1
        self._z2 = array("d")    # Neumaier compensation for _s2

    # -- internals -------------------------------------------------------
    def _slot_of(self, chain):
        i = self._slot.get(chain)
        if i is None:
            i = len(self._cnt)
            self._slot[chain] = i
            self._cnt.append(0)
            self._s1.append(0.0)
            self._s2.append(0.0)
            self._z1.append(0.0)
            self._z2.append(0.0)
        return i

    @staticmethod
    def _neumaier(arr, zarr, i, value):
        """Add *value* into arr[i], accumulating the rounding error in zarr[i]."""
        total = arr[i]
        t = total + value
        if abs(total) >= abs(value):
            zarr[i] += (total - t) + value
        else:
            zarr[i] += (value - t) + total
        arr[i] = t

    # -- public API ------------------------------------------------------
    def set_origin(self, value):
        """Pin the common origin; call before observing anything."""
        self._origin = float(value)

    def observe(self, chain, value):
        """Consume one archived observation of *chain* (single pass)."""
        i = self._slot_of(chain)
        self._cnt[i] += 1
        e = float(value) - self._origin
        self._neumaier(self._s1, self._z1, i, e)
        self._neumaier(self._s2, self._z2, i, e * e)

    def _check(self, old, new):
        """Validate one correction without touching state (no allocation)."""
        try:
            chain = old[0]
            old_value = old[1]
            new_value = new[1]
        except (TypeError, IndexError):
            raise RevisionError("malformed correction: %r -> %r" % (old, new))
        if chain not in self._slot:
            raise RevisionError("unknown chain %r" % (chain,))
        if not (isinstance(old_value, (int, float)) and isinstance(new_value, (int, float))):
            raise RevisionError("non-numeric observation in %r -> %r" % (old, new))
        if not (math.isfinite(old_value) and math.isfinite(new_value)):
            raise RevisionError("non-finite observation in %r -> %r" % (old, new))

    def revise(self, index, old, new):
        """Fold one correction into the running sums; no history is read."""
        i = self._slot_of(old[0])
        eo = float(old[1]) - self._origin
        en = float(new[1]) - self._origin
        self._neumaier(self._s1, self._z1, i, en - eo)
        self._neumaier(self._s2, self._z2, i, en * en - eo * eo)

    def revise_batch(self, changes):
        """Apply a correction batch atomically.

        For sequences the batch is validated up front, so a malformed batch
        leaves the monitor untouched.  One-shot iterators are applied directly
        (validating them would require buffering, which the memory budget
        forbids).
        """
        if isinstance(changes, (list, tuple)):
            for _index, old, new in changes:
                self._check(old, new)
            for index, old, new in changes:
                self.revise(index, old, new)
        else:
            for index, old, new in changes:
                self.revise(index, old, new)

    def rhat(self):
        """Classic unsplit, untransformed R-hat of the current state."""
        m = len(self._cnt)
        if m < 2:
            raise RevisionError("R-hat needs at least two chains, have %d" % m)
        n = self._cnt[0]
        w_sum = 0.0
        mean_sum = 0.0
        for k in range(m):
            cnt = self._cnt[k]
            s1 = self._s1[k] + self._z1[k]
            s2 = self._s2[k] + self._z2[k]
            mean = s1 / cnt
            w_sum += (s2 - s1 * mean) / (cnt - 1)
            mean_sum += mean
        w = w_sum / m
        grand = mean_sum / m
        b_sum = 0.0
        for k in range(m):
            dev = (self._s1[k] + self._z1[k]) / self._cnt[k] - grand
            b_sum += dev * dev
        b = n * b_sum / (m - 1)
        if w <= 0.0:
            raise RevisionError(
                "within-chain variance is zero; R-hat undefined for a constant stream")
        var_hat = (n - 1) / n * w + b / n
        return math.sqrt(var_hat / w)


def run(rows, revision_batches=()):
    """Consume an archived batch stream and return one R-hat per publication.

    *rows* is an iterable of ``(chain, value)`` pairs delivered interleaved;
    it is traversed exactly once.  *revision_batches* is an iterable of
    batches, each an iterable of ``(index, old, new)`` corrections.

    The first element of the result is the initial publication; one further
    element follows each revision batch, in the order given.
    """
    monitor = RhatMonitor()
    it = iter(rows)
    try:
        first = next(it)
    except StopIteration:
        raise RevisionError("no observations supplied")
    monitor.set_origin(first[1])
    monitor.observe(first[0], first[1])
    for chain, value in it:
        monitor.observe(chain, value)

    results = [monitor.rhat()]
    for changes in revision_batches:
        monitor.revise_batch(changes)
        results.append(monitor.rhat())
    return results
