"""AI-20261211-B30 - grouped, mask-aware integer means.

Each training record holds ``m`` sensors x ``w`` sample axes of integer
observations plus a per-(sensor, axis) validity mask, and every sensor belongs
to one of ``G`` groups.  For each (record, group, sample-axis) cell we need the
integer mean of the valid observations only, exact halves rounded away from
zero, and 0 for a cell with no valid observation.

Reference semantics (``B30.py``, record ``i``, group ``j``, axis ``t``)::

    r = sum over sensors s in group j of  a[i, s, t] * used[i, s, t]
    c = sum over sensors s in group j of  used[i, s, t]
    z = 0                                        if c == 0
      = sign(r) * ((|r| + c // 2) // c)          otherwise

``c`` is per axis, not per group: a sensor only contributes to the axes where
it is valid, so two axes of one group can have different counts.  ``|r| + c//2``
is non-negative and ``c >= 1`` makes the inner division a plain floor division
on non-negative integers, and that expression is exactly "round half away from
zero" (a true tie needs ``2|r| % c == c``, i.e. an odd ``c``, and then
``c // 2`` is the correct floor of ``c / 2``).

Fast path
---------
The group reduction is an integer scatter-add, which is exactly a
``(n*G, w) <- (n*G, m) @ (n, m, w)`` matrix product with the 0/1 group
incidence matrix.  Every partial sum is an integer bounded by
``m * max|a * used|``, so the result is *exactly* representable in float32 when
that bound is below ``2**24``.  The float32 BLAS product is therefore
bit-exact, not an approximation; wider inputs step down to float64 and then to
an exact int64 ``index_add_``.  No per-record Python loop is needed.
"""

from __future__ import annotations

import argparse
import json
from statistics import median
from time import perf_counter_ns

import numpy as np
import torch

N_GROUPS = 6
_F32_EXACT = 1 << 24   # largest integer range float32 holds exactly
_F64_EXACT = 1 << 53   # ... and float64

torch.set_num_threads(1)


# --------------------------------------------------------------------------
# input normalisation
# --------------------------------------------------------------------------

def _to_numpy(x):
    if isinstance(x, torch.Tensor):
        return x.detach().cpu().numpy()
    return np.asarray(x)


def _unpack(inputs, used=None, group=None):
    """Accept the fixture dict, a (a, used, group) sequence, or three arrays."""
    if used is not None or group is not None:
        if used is None or group is None:
            raise TypeError("give all of a, used and group")
        return inputs, used, group
    if isinstance(inputs, dict):
        return inputs["a"], inputs["used"], inputs["group"]
    a, u, g = inputs
    return a, u, g


def _prepare(inputs, n_groups, used=None, group=None):
    a, used, group = (_to_numpy(x) for x in _unpack(inputs, used, group))

    if a.ndim != 3:
        raise ValueError("a must have shape (n, m, w)")
    n, m, w = a.shape
    if used.shape != a.shape:
        raise ValueError("used must have the same shape as a")
    if group.shape != (n, m):
        raise ValueError("group must have shape (n, m)")

    if a.dtype.kind == "b":
        a = a.astype(np.int8)
    if a.dtype.kind not in "iu":
        raise TypeError(f"a must be an integer array, got {a.dtype}")
    if used.dtype.kind == "b":
        used = used.astype(np.int8)
    elif used.dtype.kind not in "iu":
        raise TypeError(f"used must be an integer or bool array, got {used.dtype}")
    if group.dtype.kind not in "iu":
        raise TypeError(f"group must be an integer array, got {group.dtype}")

    group = group.astype(np.intp, copy=False)
    if group.size and (group.min() < 0 or group.max() >= n_groups):
        raise ValueError(f"group ids must lie in [0, {n_groups})")

    return a, used, group, n_groups


# --------------------------------------------------------------------------
# helpers
# --------------------------------------------------------------------------

def _group_incidence(group, n_groups):
    """(n, m) group ids -> contiguous float32 (n, n_groups, m) 0/1 matrix."""
    n, m = group.shape
    oh = np.zeros((n, n_groups, m), dtype=np.float32)
    oh[np.arange(n)[:, None], group, np.arange(m)[None, :]] = 1.0
    return oh


def _round_cells(total, count):
    """Integer mean with exact halves away from zero; empty cells -> 0.

    ``total`` / ``count`` are float arrays holding exact integers.
    """
    ri = total.astype(np.int64)
    ci = count.astype(np.int64)
    safe = np.maximum(ci, 1)
    magnitude = (np.abs(ri) + ci // 2) // safe
    return np.where(ci > 0, np.sign(ri) * magnitude, 0).astype(np.int64, copy=False)


def _scatter_int64(a, used, group, n_groups):
    """Exact int64 index_add_ fallback for magnitudes beyond float64."""
    n, m, w = a.shape
    rows = (torch.arange(n, dtype=torch.int64)[:, None] * n_groups
            + torch.as_tensor(group, dtype=torch.int64)).reshape(-1)

    av = torch.as_tensor(a, dtype=torch.int64).reshape(n * m, w)
    uv = torch.as_tensor(used, dtype=torch.int64).reshape(n * m, w)
    av.mul_(uv)

    total = torch.zeros(n * n_groups, w, dtype=torch.int64)
    total.index_add_(0, rows, av)
    count = torch.zeros(n * n_groups, w, dtype=torch.int64)
    count.index_add_(0, rows, uv)

    return _round_cells(total.view(n, n_groups, w).numpy(),
                        count.view(n, n_groups, w).numpy())


# --------------------------------------------------------------------------
# entry points
# --------------------------------------------------------------------------

def solve(inputs, n_groups: int = N_GROUPS, used=None, group=None) -> np.ndarray:
    """Return the (n, n_groups, w) int64 result as a numpy array.

    ``inputs`` is either the fixture dict (``a``/``used``/``group``), an
    ``(a, used, group)`` sequence, or ``a`` with ``used`` and ``group`` given
    separately.
    """
    a, used, group, n_groups = _prepare(inputs, n_groups, used, group)
    n, m, w = a.shape

    if a.size == 0:
        return np.zeros((n, n_groups, w), dtype=np.int64)

    # Every partial sum stays integral, so pick the narrowest exact float.
    bound = int(m) * max(abs(int(a.min())), abs(int(a.max())))
    ubound = max(abs(int(used.min())), abs(int(used.max())))
    bound *= max(ubound, 1)

    if bound < _F32_EXACT:
        dtype = np.float32
    elif bound < _F64_EXACT:
        dtype = np.float64
    else:
        return _scatter_int64(a, used, group, n_groups)

    incidence = _group_incidence(group, n_groups)

    values = a.astype(dtype)
    values *= used

    weights = np.empty(used.shape, dtype=dtype)
    np.copyto(weights, used, casting="unsafe")

    total = np.matmul(incidence, values)
    count = np.matmul(incidence, weights)
    return _round_cells(total, count)


def run(inputs, n_groups: int = N_GROUPS, used=None, group=None) -> torch.Tensor:
    """Same as :func:`solve` but returns the int64 torch tensor of the fixture."""
    return torch.as_tensor(solve(inputs, n_groups, used, group), dtype=torch.int64)


# --------------------------------------------------------------------------
# CLI, mirroring B30.py so both sides can be diffed directly
# --------------------------------------------------------------------------

def _summarise(result, solution_ms=None, print_all=False):
    arr = np.asarray(result)
    values = arr.tolist() if print_all else arr.ravel()[:12].tolist()
    payload = {"shape": list(arr.shape), "values": values}
    if solution_ms is not None:
        payload["solution_ms"] = solution_ms
    return json.dumps(payload, ensure_ascii=False, allow_nan=False)


def main(argv=None):
    import os
    import sys

    here = os.path.dirname(os.path.abspath(__file__))
    if here not in sys.path:      # `python -I` does not add the script dir
        sys.path.insert(0, here)
    import B30

    p = argparse.ArgumentParser()
    p.add_argument("tier", type=int, choices=(0, 1, 2), nargs="?", default=0)
    p.add_argument("seed", type=int, nargs="?", default=17)
    p.add_argument("--repeats", type=int, default=5)
    p.add_argument("--all", action="store_true")
    p.add_argument("--check", action="store_true",
                   help="also run the B30 reference once and verify equality")
    args = p.parse_args(argv)

    fixture, reference = B30.fixture(args.seed, args.tier)
    inputs = {k: fixture[k] for k in ("a", "used", "group")}

    readings = []
    result = None
    for _ in range(max(args.repeats, 1)):
        start = perf_counter_ns()
        result = solve(inputs)
        readings.append((perf_counter_ns() - start) / 1e6)

    if args.check:
        exact = bool(np.array_equal(result, reference().numpy()))
        print(f"# exact_match={exact}", flush=True)

    print(_summarise(result, median(readings), args.all))


if __name__ == "__main__":
    main()
