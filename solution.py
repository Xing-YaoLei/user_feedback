"""AI-20261211-S22 — eight dyadic-scale orthonormal Haar detail energies.

For equally spaced observations x[0..n-1], each dyadic scale s in
{2,4,8,16,32,64,128,256} contributes the energy of the Haar detail
coefficients on every *complete, non-overlapping* block of length s:

    E_s = (1 / s) * sum_over_blocks ( sum(block[:s/2]) - sum(block[s/2:]) ) ** 2

which is the orthonormal Haar normalisation (the detail filter is (+1,-1)
scaled by 1/sqrt(s), and dividing the squared coefficient sum by s is exactly
that normalisation).

The computation is translation invariant by construction: every level works on
the *differences* of adjacent partial sums, so adding one and the same integer
to all observations leaves every E_s unchanged (bit-for-bit here, because the
input is centred by x[0] before any arithmetic).

All arithmetic is exact integer arithmetic in int64. There is no floating
point accumulation, so the result is the exact dyadic rational rounded once to
float64. With the centred data the magnitudes are tiny (centred values are
bounded by the observation spread, not by their absolute offset), so int64
never overflows even when the raw observations carry a very large common
offset.

The dyadic cascade computes every scale in a single O(n) pass, versus the
O(n * 8) of the direct per-scale reference which also performs Python-level
per-block work.
"""

from __future__ import annotations

import json
import sys

import numpy as np

SCALES = (2, 4, 8, 16, 32, 64, 128, 256)


def _as_int64(x):
    """Return the observations as a 1-D int64 array without overflow.

    A common large integer offset is removed with Python integers first when
    the raw values do not fit int64, so that ``x - x[0]`` cannot wrap.
    """
    arr = np.asarray(x)
    if arr.ndim != 1:
        arr = arr.ravel()
    if arr.dtype == np.int64:
        return arr
    if np.issubdtype(arr.dtype, np.integer):
        return arr.astype(np.int64)
    if np.issubdtype(arr.dtype, np.floating):
        if not np.all(np.isfinite(arr)) or np.any(arr != np.floor(arr)):
            raise ValueError("observations must be finite integers")
        out = arr.astype(np.int64)
        if not np.array_equal(out.astype(np.float64), arr):
            raise ValueError("observations are not exactly representable as int64")
        return out
    # Arbitrary Python ints: centre in the Python-int domain, then cast.
    vals = [int(v) for v in arr.tolist()]
    if not vals:
        raise ValueError("empty observation vector")
    ref = vals[0]
    centred = [v - ref for v in vals]
    if centred and (max(centred) > np.iinfo(np.int64).max or min(centred) < np.iinfo(np.int64).min):
        raise ValueError("centred observations do not fit int64")
    return np.asarray(centred, dtype=np.int64)


def haar_detail_energies(x) -> list:
    """Return the eight orthonormal Haar detail energies (scales 2..256).

    Only complete, non-overlapping blocks of each scale are used. Scales larger
    than the data admit no complete block and yield 0.0.
    """
    a = _as_int64(x)
    # Centre so that the common offset (however large) never enters the sums.
    c = a - a[0]
    n = c.size

    energies = [0.0] * len(SCALES)
    scale = 2
    for k in range(len(SCALES)):
        m = c.size // 2                      # complete adjacent pairs only
        if m == 0:
            break
        even = c[0:2 * m:2]
        odd = c[1:2 * m:2]
        d = even - odd                       # level-k Haar details
        energies[k] = int(np.dot(d, d)) / scale
        c = even + odd                       # coarser partial sums
        scale <<= 1
    return energies


def _parse_argv(argv):
    """CLI: solution.py [tier] [seed]  or  solution.py --file data.json"""
    import argparse

    p = argparse.ArgumentParser(description="eight dyadic Haar detail energies")
    p.add_argument("tier", type=int, choices=(0, 1, 2), nargs="?", default=0)
    p.add_argument("seed", type=int, nargs="?", default=17)
    p.add_argument("--file", help="JSON file holding a list of observations")
    return p.parse_args(argv)


def _load(args):
    if args.file:
        with open(args.file, "r", encoding="utf-8") as fh:
            payload = json.load(fh)
        if isinstance(payload, dict):
            payload = payload.get("x", payload.get("data", payload.get("values")))
        return np.asarray(payload, dtype=np.int64)
    n = 256 if not args.tier else 1 << 17
    x = np.random.default_rng(args.seed).integers(-55, 55, n, dtype=np.int64)
    if args.tier:
        x += 2 ** 49
    return x


def main(argv=None):
    args = _parse_argv(sys.argv[1:] if argv is None else argv)
    values = haar_detail_energies(_load(args))
    print(json.dumps({"shape": [len(values)], "values": values}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
