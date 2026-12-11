"""Fast exact solver for AI-20261211-B28.

Problem (User Prompt): every row of a 505x183 score matrix carries a valid-class
mask and a positive requested total mass.  For each row, allocate non-negative
mass to valid classes only, with the allocated sum equal to the requested total,
minimising the Euclidean distance to the valid raw scores.  This is the Euclidean
projection of the raw scores onto the simplex over the valid entries:

    p = max(x - theta, 0)  on valid entries, 0 elsewhere,
    theta chosen so that sum(p over valid) == total.

Closed form: sort valid scores descending a_1 >= a_2 >= ...; define
t_j = (sum_{i<=j} a_i - total) / j.  Then k = #{j : a_j > t_j} and
theta = t_k (the last positive term).  `a_j > t_j` is monotone (true prefix
followed by a false suffix), so k is the first false index.

Implementation strategy: only the top-K entries can ever be positive, so the
prefix of the sorted order is obtained with a partial partition (K = 16),
which is ~4x cheaper than a full sort.  Rows whose solution would need more
than K terms are detected (`a_K > t_K`) and recomputed with the full sorted
order.  Arithmetic follows the reference operation order, so results agree
bit-for-bit with the reference on the fixtures.
"""

import numpy as np
import torch

try:  # single-threaded execution, as required by the task
    torch.set_num_threads(1)
except Exception:  # pragma: no cover - torch always present in this env
    pass

# Prefix width used by the fast path.  Fixture rows need k <= 16 in practice;
# anything larger is handled by the exact fallback, so correctness never depends
# on this constant.
_TOP_K = 16


def _as_numpy(a):
    if isinstance(a, torch.Tensor):
        return a.detach().cpu().numpy()
    return np.asarray(a)


def _solve_arrays(x, valid, total):
    """Core solver on float64 numpy arrays. Returns (result, theta)."""
    x = _as_numpy(x)
    valid = _as_numpy(valid).astype(bool, copy=False)
    total = _as_numpy(total).reshape(-1).astype(np.float64, copy=False)
    if x.dtype != np.float64:
        x = x.astype(np.float64, copy=False)

    n, w = x.shape
    if x.shape != valid.shape:
        raise ValueError("scores and mask must have the same shape")
    if total.shape != (n,):
        raise ValueError("total must be a per-row vector of length n")

    K = min(_TOP_K, w)
    neg = np.where(valid, -x, np.inf)  # ascending order of -x == descending x

    # K smallest entries of `neg` == K largest valid scores (invalid map to inf).
    part = np.argpartition(neg, K - 1, axis=1)[:, :K]
    ordered = np.take_along_axis(neg, part, axis=1)
    ordered.sort(axis=1, kind="quicksort")
    a = -ordered  # descending, invalid entries become -inf

    count = np.arange(1, K + 1, dtype=np.float64)
    cs = np.cumsum(a, axis=1)
    t = (cs - total[:, None]) / count

    gt = a > t
    k = gt.sum(axis=1)

    theta = np.empty(n, dtype=np.float64)
    shallow = k < K  # true prefix found inside the partial order
    idx = np.arange(n)
    theta[shallow] = t[idx[shallow], k[shallow] - 1]

    if not shallow.all():
        deep_rows = idx[~shallow]
        theta[deep_rows] = _deep_theta(x[deep_rows], valid[deep_rows],
                                       total[deep_rows])
    return x, valid, theta


def _deep_theta(x_rows, valid_rows, total_rows):
    """Exact theta for rows needing more than _TOP_K sorted terms."""
    m, w = x_rows.shape
    neg = np.where(valid_rows, -x_rows, np.inf)
    neg.sort(axis=1, kind="quicksort")
    a = -neg
    cs = np.cumsum(a, axis=1)
    count = np.arange(1, w + 1, dtype=np.float64)
    t = (cs - total_rows[:, None]) / count
    k = (a > t).sum(axis=1)  # reference formula; a>t has a true prefix
    k = np.maximum(k, 1)
    return t[np.arange(m), k - 1]


def solve(x, valid, total):
    """Return the minimal-Euclidean-mass allocation for a batch of rows.

    Accepts torch tensors or numpy arrays.  Returns the same flavour as ``x``.
    Result has zeros on invalid classes and non-negative entries elsewhere.
    """
    x_np, valid_np, theta = _solve_arrays(x, valid, total)
    out = x_np - theta[:, None]
    np.maximum(out, 0.0, out=out)
    out = np.where(valid_np, out, 0.0)
    if isinstance(x, torch.Tensor):
        return torch.from_numpy(out)
    return out


def solve_inputs(inputs, *, as_torch=None):
    """Convenience wrapper taking the dict produced by ``B28.fixture``."""
    result = solve(inputs["x"], inputs["valid"], inputs["total"])
    if as_torch is True and not isinstance(result, torch.Tensor):
        result = torch.from_numpy(result)
    if as_torch is False and isinstance(result, torch.Tensor):
        result = result.numpy()
    return result


__all__ = ["solve", "solve_inputs"]


if __name__ == "__main__":
    import argparse
    import json
    import os
    import sys
    from statistics import median
    from time import perf_counter_ns

    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import B28

    parser = argparse.ArgumentParser()
    parser.add_argument("tier", type=int, choices=(0, 1, 2), nargs="?", default=0)
    parser.add_argument("seed", type=int, nargs="?", default=17)
    parser.add_argument("--repeats", type=int, default=1)
    parser.add_argument("--all", action="store_true")
    args = parser.parse_args()

    inputs, reference = B28.fixture(args.seed, args.tier)

    read_ref, read_sol = [], []
    result = None
    for _ in range(args.repeats):
        start = perf_counter_ns()
        result = reference()
        read_ref.append((perf_counter_ns() - start) / 1e6)

        start = perf_counter_ns()
        result = solve(inputs["x"], inputs["valid"], inputs["total"])
        read_sol.append((perf_counter_ns() - start) / 1e6)

    result = np.asarray(result)
    values = result.tolist() if args.all else result.ravel()[:12].tolist()
    print(json.dumps(dict(shape=list(result.shape), values=values,
                          reference_ms=median(read_ref), solution_ms=median(read_sol)),
                     ensure_ascii=False, allow_nan=False))
