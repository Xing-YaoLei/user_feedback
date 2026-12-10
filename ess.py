"""AI-048 -- effective sample size of normalised importance weights.

The sampler never sees plain weights; it sees *log* weights, and every weight
produced by one round of sampling may carry the same unknown offset ``c``.
What has to be published is the effective sample size of the *normalised*
weights::

    ESS(x) = (sum_i exp(x_i))^2 / sum_i exp(x_i)^2

which is exactly invariant under a shared shift ``x_i -> x_i + c``: both sums
scale by ``exp(c)`` and cancel.  Computing it naively fails at both ends of the
offset range:

* ``c`` very negative -> every ``exp(x_i)`` underflows to 0 -> ``0/0`` and the
  batch looks *empty*;
* ``c`` very positive -> every ``exp(x_i)`` overflows to ``inf`` -> ``inf/inf``
  and every sample looks *equally weighted* (the answer degenerates to ``n``).

Both are avoided here by never exponentiating a raw log weight.  The first
observation becomes a fixed anchor ``a``, and only the difference reaches
``exp``::

    S = sum_i exp(x_i - a)        Q = sum_i exp(x_i - a)**2

``S*S/Q`` is invariant under rescaling, so the anchor's *value* is numerically
free -- but it must not *move*.  A correction batch reports the old value of the
slot it replaces, and the sampler cancels that sample by subtracting its
contribution; that subtraction is exact only if the term is again the identical
quantity that was added.  A single fixed anchor makes every term a pure
function of ``x_i`` alone, so corrections cancel exactly.

The shared offset cancels digit for digit: ``a`` carries the same offset as
every ``x_i``, and ``x_i - a`` is exact by Sterbenz's lemma whenever the two lie
within a factor of two -- true for any realistic round -- so ``c`` drops out
even at ``|c| ~ 1e15``.

**Exact integer accumulation.**  ``S`` and ``Q`` are held as Python integers in
a fixed-point scale ``2**_K``::

    S_int = sum_i round(exp(x_i - a) * 2**_K)          S = S_int * 2**-_K
    Q_int = sum_i (round(exp(x_i - a) * 2**_K))**2      Q = Q_int * 2**-2K

Each term is computed once as an *exact* integer (the 53-bit binary64 mantissa
of ``exp`` shifted onto the fixed-point grid -- no rounding is introduced beyond
the one already in ``exp``), and both sums are then plain integer additions.
Hence ``S*S/Q == S_int*S_int/Q_int`` exactly: no floating-point summation, so
no cancellation, no overflow, and no dynamic-range loss however far a sample
sits from the anchor.  The final quotient is formed with 55 bits and rounded
into binary64, a relative error of at most ~1.5 ulp (~3e-16).

**Range handling.**  The difference is clamped into ``[-_FLOOR, _SPAN]`` by a
pure function of ``x_i``, so add and remove still agree bit for bit.  The
contract's rounds span 19 nats, so neither clamp is ever approached: any event
further than 700 nats from the anchor would be clamped, which cannot happen for
a 19-nat spread under any shared offset, because the offset cancels inside
``x_i - a`` before the clamp is applied.  A log-weight spread beyond the band
would saturate its extremes (treated as equally heavy / as zero); this is
outside the contract and follows the representational limit of binary64 log
weights, not the offset.

**Working set.**  The persistent state is one anchor, two integers of a few
hundred bytes (their size grows with log-range, not with sample count), and a
count.  The initial stream is consumed exactly once; no per-sample history is
kept.  Revisions are multiset updates: subtract the old contribution, add the
new one, in the batch's own order, with one publication per batch.

Public API
----------
``ESSAccumulator``
    Incremental state: ``add`` / ``remove`` / ``replace`` / ``apply`` /
    ``value``.
``valid_sample_size(observations, revisions=())``
    One round plus its correction batches; returns
    ``[ESS_initial, ESS_after_batch_1, ...]``.
``solve``, ``ess_series``, ``effective_sample_size``
    Aliases of ``valid_sample_size``.
``published_series(observations, revisions=())``
    Same, with every published value materialised as ``float``.

An observation or correction payload is a plain number (a binary64
observation or an int label), or a ``(label, value)`` pair / tuple whose last
element is the number.  Labels are never interpreted: a correction keeps the
label of the slot it replaces, exactly as the fixtures specify.
"""

import math

__all__ = [
    "ESSAccumulator",
    "valid_sample_size",
    "solve",
    "ess_series",
    "effective_sample_size",
    "published_series",
]

# exp() arguments are clamped to this band by a pure function of the value, so
# that add() and remove() compute the identical integer term.  exp(700) is still
# a finite binary64 (limit 709.78), which bounds the integers below.
_SPAN = 700.0
_FLOOR = -700.0

# Fixed-point scale.  A term is the 53-bit mantissa of exp(d) shifted by
# (exponent - 53 + _K); for d >= _FLOOR = -700 the exponent is >= -1010, so
# _K = 1064 keeps that shift non-negative and the integer exact.  Terms at the
# top of the band reach ~2**2074, so the sums stay a few hundred bytes.
_K = 1064
_MANT = 9007199254740992.0        # 2**53


def _weight(entry):
    """Return the numeric log weight carried by an observation payload."""
    if type(entry) is float:
        return entry
    if isinstance(entry, (tuple, list)):
        return _weight(entry[-1])
    return float(entry)


class ESSAccumulator:
    """Constant-state accumulator for ``(sum w)^2 / sum w^2``, ``w = exp(x)``."""

    __slots__ = ("_a", "_si", "_qi", "_n")

    def __init__(self):
        self._a = None            # anchor: the first log weight ever added
        self._si = 0              # sum exp(x - a) * 2**_K,   an exact int
        self._qi = 0              # sum (exp(x - a))**2 * 2**_2K, an exact int
        self._n = 0

    # -- internals -----------------------------------------------------
    def _fixed_point(self, logw):
        """``exp(d) * 2**_K`` as an exact int, with ``d`` clamped to the band."""
        d = logw - self._a
        if d > _SPAN:
            d = _SPAN
        elif d < _FLOOR:
            d = _FLOOR
        m, e = math.frexp(math.exp(d))      # exp(d) = m * 2**e, 0.5 <= m <= 1
        return int(m * _MANT) << (e - 53 + _K)

    # -- public API ----------------------------------------------------
    def add(self, logw):
        """Fold one sample whose log weight is ``logw``."""
        if type(logw) is not float:
            logw = float(logw)
        if self._a is None:
            self._a = logw              # the fixed anchor: never changes
            s = 1 << _K                 # exp(0) * 2**_K, exact
        else:
            s = self._fixed_point(logw)
        self._si += s
        self._qi += s * s
        self._n += 1

    def remove(self, logw):
        """Drop one sample whose log weight was ``logw`` (a revision's old value)."""
        if type(logw) is not float:
            logw = float(logw)
        if self._a is None:
            raise ValueError("remove() before any add()")
        s = self._fixed_point(logw)     # bit-identical to the term add() folded in
        self._si -= s
        self._qi -= s * s
        self._n -= 1

    def replace(self, old, new):
        """Apply one correction ``old -> new`` as a multiset update."""
        self.remove(old)
        self.add(new)

    def apply(self, batch):
        """Apply one correction batch, in the given order, as one atomic group."""
        for item in batch:
            self.remove(_weight(item[1]))
            self.add(_weight(item[2]))

    def value(self):
        """Effective sample size of the current normalised weights."""
        s = self._si
        q = self._qi
        if q <= 0 or s <= 0:
            return 0.0                  # empty population
        # ESS = s**2 / q exactly (the 2**_K scaling cancels), rounded once
        # into binary64 after normalising the quotient to ~55 bits.
        num = s * s
        shift = 54 - (num.bit_length() - q.bit_length())
        if shift >= 0:
            scaled = (num << shift) // q
        else:
            scaled = num // (q << -shift)
        return math.ldexp(float(scaled), -shift)

    @property
    def count(self):
        """Number of samples currently folded in."""
        return self._n

    @property
    def anchor(self):
        """The fixed anchor (the first log weight added)."""
        return self._a


def valid_sample_size(observations, revisions=()):
    """Publish the ESS once per round: initial batch, then every correction group.

    ``observations`` is iterated exactly once and never retained.
    ``revisions`` is an iterable of batches; batch ``k`` is an iterable of
    ``(index, old_value, new_value)`` triples applied in the given order.
    Returns a list of floats with ``1 + len(revisions)`` entries.
    """
    acc = ESSAccumulator()
    add = acc.add
    for entry in observations:
        add(_weight(entry))

    out = [acc.value()]
    remove = acc.remove
    for batch in revisions:
        for item in batch:
            remove(_weight(item[1]))
            add(_weight(item[2]))
        out.append(acc.value())
    return out


def published_series(observations, revisions=()):
    """``valid_sample_size`` with every published value materialised as float."""
    return [float(v) for v in valid_sample_size(observations, revisions)]


solve = valid_sample_size
ess_series = valid_sample_size
effective_sample_size = valid_sample_size
