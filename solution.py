"""Fast batch quantizer for AI-20261211-B02.

Semantics (identical to the reference in B02.py, bit-for-bit):

    out[i, j] = clamp(-128, 127, round_half_even(d[i, j] / den[i]) + zero[i])

i.e. each integer reading is divided by that row's *even* denominator,
rounded half-to-even (so a value landing exactly on a half step goes to the
even quotient *before* the zero offset is applied), shifted by the row's zero
offset, then saturated to the signed 8-bit range.  Output is float64,
matching the reference.

Why this is exact in floating point
-----------------------------------
The inputs are small integers: |d| <= 327 and den in [2, 32].  Hence:

* d / den is exactly representable when it is a half-integer (denominator 2),
  and IEEE-754 division returns that exact value, so the tie is a true tie;
* when d / den is *not* a tie, the exact rational is at least 1/den >= 1/32
  away from the nearest half-integer, far above the ~2.8e-14 spacing of
  doubles near magnitude 164, so rounding the double can never manufacture a
  spurious tie.

Therefore ``round_`` on the double quotient reproduces torch.round on the
reference's double quotient, which is round-half-to-even.  (Exhaustively
checked over every d in [-327, 327] and every even den in [2, 32] by
run_tests.py.)
"""

from __future__ import annotations

import torch

__all__ = ["quantize"]

_LOW = -128.0
_HIGH = 127.0


def quantize(d: torch.Tensor, den: torch.Tensor, zero: torch.Tensor) -> torch.Tensor:
    """Quantize a batch of integer readings.

    Parameters
    ----------
    d    : (n, w) integer tensor of readings.
    den  : (n, 1) even integer tensor of per-row denominators.
    zero : (n, 1) integer tensor of per-row zero offsets.

    Returns
    -------
    (n, w) float64 tensor, saturated to [-128, 127].
    """
    out = d.to(torch.float64)      # exact for these integer magnitudes
    out.div_(den)                  # per-row division, broadcast over columns
    out.round_()                   # round half to even
    out.add_(zero)                 # apply the zero offset *after* rounding
    out.clamp_(_LOW, _HIGH)        # signed int8 range
    return out
