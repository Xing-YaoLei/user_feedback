"""Batched lower-bidiagonal solver for AI-20261211-B26.

Each request i supplies a lower-bidiagonal system

    d[i,0] x[i,0]                                   = y[i,0]
    d[i,j] x[i,j] + sub[i,j] x[i,j-1]               = y[i,j]   (j >= 1)

which is solved only over the request's actual length L_i; outputs at
positions j >= L_i are zero.  Diagonals d are strictly positive and the
sub-diagonal sub may have either sign.  B26 builds the matrix with
``torch.diag(d) + torch.diag(sub[1:L], diagonal=-1)`` so the sub-diagonal
matrix entry is exactly ``sub[j]`` (with its sign).

The reference implementation loops over requests and calls
``torch.linalg.solve_triangular`` per request.  Here every request is solved
together with batched tensor ops so that, for the (n=485, m<=51) tier, the
whole batch finishes in well under a quarter of the per-request time.

Two solvers are provided:

* :func:`solve_batched` -- Hillis-Steele parallel-prefix scan, O(log m)
  batched kernel launches (6 rounds for m=51).  This is the default.
* :func:`solve_batched_sequential` -- the direct forward-substitution loop,
  O(m) batched launches, kept as an independent cross-check.

The recurrence is written as an affine map x -> a*x + b carried along j:

    x_0     = y_0 / d_0
    x_j     = (-sub_j / d_j) * x_{j-1} + y_j / d_j

so per-column maps are (a_j, b_j) with a_0 = 0, and composing maps
(a1, b1) after (a0, b0) gives (a1*a0, a1*b0 + b1).  An inclusive parallel
prefix over this associative composition yields every x_j in O(log m)
rounds.  Everything runs in float64 with a single torch thread.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from statistics import median
from time import perf_counter_ns

import numpy as np
import torch

torch.set_num_threads(1)


def _zero_beyond_length(x: torch.Tensor, lengths: torch.Tensor) -> torch.Tensor:
    """Return entries past each request length as canonical positive zero.

    ``torch.where`` selects the zero branch outright (rather than multiplying
    by 0.0, which would preserve the sign of a negative zero), matching the
    positive zeros of the reference's pre-allocated output.
    """
    n, m = x.shape
    keep = torch.arange(m, device=x.device).unsqueeze(0) < lengths.unsqueeze(1)
    return torch.where(keep, x, torch.zeros_like(x))


def solve_batched(d: torch.Tensor, sub: torch.Tensor, y: torch.Tensor,
                  lengths: torch.Tensor) -> torch.Tensor:
    """Solve all lower-bidiagonal systems in one batched parallel scan.

    Parameters
    ----------
    d, sub, y : (n, m) double tensors; ``d`` is strictly positive.
    lengths : (n,) integer tensor of actual per-request lengths (1 <= L_i <= m).

    Returns
    -------
    (n, m) double tensor with the solution in columns ``0:L_i`` and zeros
    elsewhere for every request i.
    """
    n, m = d.shape

    # Per-column affine maps (a_j, b_j): x_j = a_j * x_{j-1} + b_j.
    a = -(sub / d)
    b = y / d
    a[:, 0] = 0.0  # x_0 depends only on b_0 = y_0 / d_0

    # Inclusive parallel-prefix scan via Hillis-Steele.  After round r the
    # map at column j composes the maps of columns max(0, j-2^r+1) .. j.
    shift = 1
    while shift < m:
        prev_a = torch.zeros_like(a)
        prev_b = torch.zeros_like(b)
        prev_a[:, shift:] = a[:, :-shift]
        prev_b[:, shift:] = b[:, :-shift]
        # compose current map (a, b) after the carried map (prev_a, prev_b):
        # x = a * (prev_a * x + prev_b) + b
        b = a * prev_b + b
        a = a * prev_a
        shift <<= 1

    # a is now 0 everywhere (the composed map is a constant); b holds x.
    return _zero_beyond_length(b, lengths)


def solve_batched_sequential(d: torch.Tensor, sub: torch.Tensor,
                             y: torch.Tensor,
                             lengths: torch.Tensor) -> torch.Tensor:
    """Direct batched forward substitution; independent reference for tests."""
    n, m = d.shape
    x = torch.empty_like(y)
    x[:, 0] = y[:, 0] / d[:, 0]
    for j in range(1, m):
        x[:, j] = (y[:, j] - sub[:, j] * x[:, j - 1]) / d[:, j]
    return _zero_beyond_length(x, lengths)


def _load_fixture(tier: int, seed: int):
    # B26.py is the trusted, task-supplied generator; import it as a module.
    # sys.path is adjusted explicitly because the interpreter is run with -I,
    # under which the script directory is not added automatically.
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import B26
    data, ref = B26.fixture(seed, tier)
    return data, ref


def _time_ms(fn, repeats: int) -> tuple[torch.Tensor, float]:
    readings = []
    result = None
    for _ in range(repeats):
        start = perf_counter_ns()
        result = fn()
        readings.append((perf_counter_ns() - start) / 1e6)
    return result, median(readings)


def main() -> None:
    p = argparse.ArgumentParser(description="Batched lower-bidiagonal solver")
    p.add_argument("tier", type=int, nargs="?", default=1, choices=(0, 1, 2))
    p.add_argument("seed", type=int, nargs="?", default=17)
    p.add_argument("--repeats", type=int, default=5)
    p.add_argument("--all", action="store_true",
                   help="print the full result matrix instead of a preview")
    p.add_argument("--sequential", action="store_true",
                   help="use the O(m) forward-substitution solver")
    args = p.parse_args()

    data, ref = _load_fixture(args.tier, args.seed)
    solver = solve_batched_sequential if args.sequential else solve_batched
    fn = lambda: solver(data["d"], data["sub"], data["y"], data["lengths"])  # noqa: E731

    result, solve_ms = _time_ms(fn, args.repeats)
    _, ref_ms = _time_ms(ref, args.repeats)

    arr = np.asarray(result)
    values = arr.tolist() if args.all else arr.ravel()[:12].tolist()
    print(json.dumps(dict(shape=list(arr.shape), values=values,
                          solve_ms=solve_ms, reference_ms=ref_ms,
                          speedup=ref_ms / solve_ms),
                     ensure_ascii=False, allow_nan=False))


if __name__ == "__main__":
    main()
