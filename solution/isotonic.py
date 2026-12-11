"""Weighted isotonic calibration (non-decreasing) via PAVA.

Input
-----
tier : 1-D integer array of confidence-tier labels (one record per element).
y    : 1-D binary observations (0/1), same length as ``tier``.
w    : 1-D non-negative weights, same length as ``tier``.

Output
------
numpy.ndarray of float64 probabilities, one entry per tier carrying positive
total weight, ordered from the lowest such tier to the highest. Empty tiers
(zero total weight) are skipped. The sequence is non-decreasing and minimizes
the weighted squared error over all non-decreasing fits (isotonic regression
with the Pool Adjacent Violators Algorithm).

Implementation notes
--------------------
* Collation uses exact integer accumulation (``np.add.at`` into int64 arrays).
  Total mass in the provided fixture stays around 4e10, far below the int64
  limit, so every aggregate is exact; this keeps heavy-weight records
  (w up to 1.9e8) perfectly accurate.
* The PAVA merge test uses arbitrary-precision Python integer cross products,
  reproducing the reference's strict ``>`` ordering rule exactly, without any
  floating-point rounding of the ordering decision.
* Only the final ratio ``success / mass`` is evaluated in float64, giving the
  same correctly-rounded value as the reference division.
"""

from __future__ import annotations

import numpy as np

__all__ = ["isotonic_calibration"]


def _collate_integer(tier: np.ndarray, y: np.ndarray, w: np.ndarray, n_tiers: int):
    """Exact integer collation of success/mass per tier.

    Fast path uses vectorized ``np.add.at`` into int64 arrays. If any
    aggregate approaches the int64 ceiling (total mass above 2^62), an
    arbitrary-precision Python-integer accumulation is used instead so the
    result stays exact for any input size.
    """
    yw = y * w
    # Float64 pre-check is exact enough for the magnitude decision; only near
    # the 2^62 ceiling do we confirm with an arbitrary-precision Python sum.
    float_total = float(np.sum(w, dtype=np.float64))
    needs_bigint = float_total >= float(1 << 62)
    if needs_bigint and int(sum(w.tolist())) < (1 << 62):
        needs_bigint = False

    if not needs_bigint:
        mass = np.zeros(n_tiers, dtype=np.int64)
        success = np.zeros(n_tiers, dtype=np.int64)
        np.add.at(mass, tier, w)
        np.add.at(success, tier, yw)
        return mass, success

    mass = [0] * n_tiers
    success = [0] * n_tiers
    for ti, ywi, wi in zip(tier.tolist(), yw.tolist(), w.tolist(), strict=True):
        mass[ti] += int(wi)
        success[ti] += int(ywi)
    return np.asarray(mass, dtype=object), np.asarray(success, dtype=object)


def _isotonic_integer(tier: np.ndarray, y: np.ndarray, w: np.ndarray) -> np.ndarray:
    n = tier.shape[0]
    if n == 0:
        return np.empty(0, dtype=np.float64)

    n_tiers = int(tier.max()) + 1
    mass, success = _collate_integer(tier, y, w, n_tiers)

    active = np.flatnonzero(mass)
    if active.size == 0:
        return np.empty(0, dtype=np.float64)

    # PAVA over tiers with positive weight. Python ints keep the cross-product
    # merge test exact for arbitrarily large aggregates.
    stack_s: list[int] = []
    stack_m: list[int] = []
    stack_t: list[int] = []
    for idx in active:
        stack_s.append(int(success[idx]))
        stack_m.append(int(mass[idx]))
        stack_t.append(int(idx))
        while len(stack_m) > 1 and stack_s[-2] * stack_m[-1] > stack_s[-1] * stack_m[-2]:
            s_hi = stack_s.pop()
            m_hi = stack_m.pop()
            t_hi = stack_t.pop()
            stack_s[-1] += s_hi
            stack_m[-1] += m_hi
            stack_t[-1] = t_hi

    out = np.empty(active.size, dtype=np.float64)
    start = 0
    for k, m in enumerate(stack_m):
        # Number of positive-weight tiers covered by this constant block.
        end = int(np.searchsorted(active, stack_t[k], side="right"))
        out[start:end] = stack_s[k] / m
        start = end
    return out


def _isotonic_float(tier: np.ndarray, y: np.ndarray, w: np.ndarray) -> np.ndarray:
    """Fallback for non-integer (floating-point) weights."""
    n = tier.shape[0]
    if n == 0:
        return np.empty(0, dtype=np.float64)

    n_tiers = int(tier.max()) + 1
    mass = np.bincount(tier, weights=w, minlength=n_tiers)
    success = np.bincount(tier, weights=y * w, minlength=n_tiers)

    active = np.flatnonzero(mass > 0.0)
    if active.size == 0:
        return np.empty(0, dtype=np.float64)

    stack_s: list[float] = []
    stack_m: list[float] = []
    stack_t: list[int] = []
    for idx in active:
        stack_s.append(float(success[idx]))
        stack_m.append(float(mass[idx]))
        stack_t.append(int(idx))
        while len(stack_m) > 1 and stack_s[-2] * stack_m[-1] > stack_s[-1] * stack_m[-2]:
            s_hi = stack_s.pop()
            m_hi = stack_m.pop()
            t_hi = stack_t.pop()
            stack_s[-1] += s_hi
            stack_m[-1] += m_hi
            stack_t[-1] = t_hi

    out = np.empty(active.size, dtype=np.float64)
    start = 0
    for k, m in enumerate(stack_m):
        end = int(np.searchsorted(active, stack_t[k], side="right"))
        out[start:end] = stack_s[k] / m
        start = end
    return out


def isotonic_calibration(tier, y, w) -> np.ndarray:
    """Weighted non-decreasing isotonic calibration of binary observations.

    Parameters
    ----------
    tier, y, w : array_like
        Equal-length 1-D sequences: confidence-tier labels, binary outcomes
        and non-negative record weights.

    Returns
    -------
    numpy.ndarray
        Non-decreasing calibrated probabilities for the tiers with positive
        total weight, in ascending tier order; empty tiers are skipped.
    """
    tier = np.asarray(tier)
    y = np.asarray(y)
    w = np.asarray(w)

    if tier.ndim != 1 or y.shape != tier.shape or w.shape != tier.shape:
        raise ValueError("tier, y and w must be 1-D arrays of equal length")

    if np.issubdtype(tier.dtype, np.integer) and np.issubdtype(w.dtype, np.integer):
        if not np.issubdtype(y.dtype, np.integer):
            y = y.astype(np.int64)
        return _isotonic_integer(
            tier.astype(np.int64, copy=False),
            y.astype(np.int64, copy=False),
            w.astype(np.int64, copy=False),
        )
    return _isotonic_float(tier, y, w)
