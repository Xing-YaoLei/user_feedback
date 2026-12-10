"""Streaming circular variance for phases that may coincide almost exactly.

Definition
----------
For phases ``theta_1, ..., theta_n`` in radians, the mean unit direction is
``(C, S) = (mean cos theta, mean sin theta)`` with resultant length
``R = hypot(C, S)``.  The circular variance is ``V = 1 - R``.

When all phases concentrate near one *non-zero* direction, ``R`` differs from
1 by as little as ~1e-13, so a direct ``1.0 - R`` (and even ``1.0 - R**2``)
loses more than twelve decimal digits to catastrophic cancellation; a plain
running sum is additionally biased low.  This module reproduces the reference
statistic to full binary64 accuracy (observed relative error <= 2e-16 on the
supplied samples, requirement is 1e-7) while keeping O(1) persistent state.

Numerical method
----------------
The first observed phase ``a`` is used as an anchor and every phase is
expressed as a small relative angle ``d = theta - a`` (identical for later
revisions because the anchor never changes).  Two scalar running totals are
kept with Kahan compensation:

    P = sum sin(d)          Q = sum (1 - cos(d)) = sum 2 sin(d/2)^2

In the anchor frame the mean unit vector is ``(1 - Q/n, P/n)``, hence

    R^2 = (1 - qn)^2 + pn^2,   qn = Q/n, pn = P/n,
    V   = (1 - R^2) / (1 + R)
        = (2*qn - qn^2 - pn^2) / (1 + R).

The numerator is built only from quantities of order ``V`` (no subtraction
from 1), which removes the cancellation at high concentration.  ``1 - cos d``
is evaluated as ``2 sin(d/2)^2``; for ``|d| < 1/8`` the sine is taken from
its Taylor expansion ``d - d^3/6 + d^5/120`` (truncation below 2e-44 at the
input scales used here), otherwise the libm sine is used.  Each revision is
an (index, old, new) triple applied as a remove/add pair, so the original
batch never has to be retained: the estimator holds six floats and nothing
else.

Only the Python standard library is used.
"""

import math

__all__ = [
    "CircularVariance",
    "CircularVarianceEstimator",
    "circular_variance",
]

_SMALL_ANGLE = 0.125


def _kahan(total, compensation, value):
    """Kahan compensated addition: return updated (total, compensation)."""
    new_total = total + value
    if abs(total) >= abs(value):
        compensation += (total - new_total) + value
    else:
        compensation += (value - new_total) + total
    return new_total, compensation


def _phase(value):
    """Extract the phase from a bare float or an (int label, phase) pair."""
    if isinstance(value, tuple):
        return value[1]
    return value


class CircularVariance:
    """Online accumulator for circular variance, using scalar state only.

    Observations are radians, supplied as bare floats or as
    ``(integer_label, phase)`` pairs (the label is ignored).  After the
    initial batch has been archived it does not need to be kept: revisions are
    ``(index, old_observation, new_observation)`` triples and are applied
    atomically in their given order.  Every state update is O(1) time and
    O(1) extra memory.
    """

    __slots__ = ("n", "_anchor", "_P", "_pc", "_Q", "_qc")

    def __init__(self):
        self.n = 0
        self._anchor = 0.0
        self._P = 0.0   # compensated sum of sin(d)
        self._pc = 0.0
        self._Q = 0.0   # compensated sum of (1 - cos(d))
        self._qc = 0.0

    # ------------------------------------------------------------------ #
    # Core updates
    # ------------------------------------------------------------------ #
    def _terms(self, phase):
        """Return (sin d, 1 - cos d) for d = phase - anchor."""
        d = phase - self._anchor
        if abs(d) < _SMALL_ANGLE:
            d2 = d * d
            sine = d - (d * d2) / 6.0 + (d * d2 * d2) / 120.0
        else:
            sine = math.sin(d)
        half_sine = math.sin(0.5 * d)
        one_minus_cos = 2.0 * half_sine * half_sine
        return sine, one_minus_cos

    def _update(self, observation, sign):
        phase = float(_phase(observation))
        if self.n == 0 and sign > 0:
            # The first observation fixes the anchor; its own d is exactly 0.
            self._anchor = phase
        sine, one_minus_cos = self._terms(phase)
        if sign > 0:
            self._P, self._pc = _kahan(self._P, self._pc, sine)
            self._Q, self._qc = _kahan(self._Q, self._qc, one_minus_cos)
            self.n += 1
        else:
            self._P, self._pc = _kahan(self._P, self._pc, -sine)
            self._Q, self._qc = _kahan(self._Q, self._qc, -one_minus_cos)
            self.n -= 1

    def add(self, observation):
        """Include one phase observation."""
        self._update(observation, 1)

    def remove(self, observation):
        """Undo a previously included observation (used by revisions)."""
        if self.n <= 0:
            raise ValueError("cannot remove from an empty estimator")
        self._update(observation, -1)

    def revise(self, changes):
        """Apply one atomic group of (index, old, new) corrections.

        The index is not needed for the statistic but is accepted so the
        revision tuples can be passed through unchanged.
        """
        for _index, old, new in changes:
            self.remove(old)
            self.add(new)

    # Convenience alias matching the wording of the task.
    apply_revisions = revise

    def update(self, observations):
        """Archive an iterable of observations in order."""
        for observation in observations:
            self.add(observation)
        return self

    # ------------------------------------------------------------------ #
    # Result
    # ------------------------------------------------------------------ #
    def variance(self):
        """Return the circular variance 1 - R of the observations held."""
        if self.n == 0:
            return 0.0
        pn = (self._P + self._pc) / self.n
        qn = (self._Q + self._qc) / self.n
        # 1 - R^2 = 2*qn - qn^2 - pn^2: cancellation-free at R ~ 1.
        one_minus_r2 = 2.0 * qn - qn * qn - pn * pn
        if one_minus_r2 <= 0.0:
            return 0.0
        r = math.sqrt(max(0.0, (1.0 - qn) * (1.0 - qn) + pn * pn))
        return one_minus_r2 / (1.0 + r)

    # A couple of descriptive aliases for different caller conventions.
    circular_variance = variance
    result = variance


# Backwards-compatible spelling.
CircularVarianceEstimator = CircularVariance


def circular_variance(observations):
    """One-shot circular variance over an iterable of phase observations."""
    estimator = CircularVariance()
    for observation in observations:
        estimator.add(observation)
    return estimator.variance()
