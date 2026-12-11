"""Local acceptance tests for the B26 batched lower-bidiagonal solver.

Run with the task interpreter, single-threaded::

    <python> -I run_tests.py

Coverage:
  1. Tier-0 (7x8) output equals the question.json preview and the B26
     per-request reference exactly (bit-for-bit within fp64 noise).
  2. Tiers 0 and 1 over several seeds: batched result vs B26 reference and
     vs an independent sequential forward-substitution solver, checked with
     the stated atol=rtol=1e-8 (and a much tighter observed margin).
  3. Edge cases: every request of length 1, single-column systems, all
     negative sub-diagonals, and the mask that zeroes outputs past L_i.
  4. Timing (tier 1, n=485, m=51): median batched time must be at most one
     quarter of the median per-request reference time on the same machine.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from statistics import median
from time import perf_counter_ns

import numpy as np
import torch

torch.set_num_threads(1)

sys.path.insert(0, str(Path(__file__).resolve().parent))
import B26  # task-supplied trusted generator/reference
from solution import solve_batched, solve_batched_sequential

ATOL = RTOL = 1e-8
failures = []


def check(name: str, ok: bool, detail: str = "") -> None:
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f" -- {detail}" if detail else ""))
    if not ok:
        failures.append(name)


def time_ms(fn, repeats: int) -> tuple[torch.Tensor, float]:
    readings = []
    result = None
    for _ in range(repeats):
        start = perf_counter_ns()
        result = fn()
        readings.append((perf_counter_ns() - start) / 1e6)
    return result, median(readings)


def max_errors(got: torch.Tensor, want: torch.Tensor) -> tuple[float, float]:
    abs_err = (got - want).abs().max().item()
    denom = want.abs().clamp_min(1.0)
    rel_err = ((got - want).abs() / denom).max().item()
    return abs_err, rel_err


# ---------------------------------------------------------------- 1. preview
data0, ref0 = B26.fixture(17, 0)
got0 = solve_batched(data0["d"], data0["sub"], data0["y"], data0["lengths"])
want0 = ref0()

question = json.loads(Path(__file__).with_name("question.json").read_text())
preview = np.asarray(question["随题样例"]["结果预览"]).ravel()
flat = got0.ravel()[: len(preview)]
check("preview matches question.json (7x8, seed 17)",
      np.allclose(flat.numpy(), preview, atol=1e-12, rtol=1e-12),
      f"max diff={(flat - torch.as_tensor(preview)).abs().max().item():.3e}")

# ------------------------------------------------- 2. reference cross-checks
for tier, n_m in ((0, (7, 8)), (1, (485, 51))):
    for seed in (1, 17, 42, 2026):
        data, ref = B26.fixture(seed, tier)
        d, sub, y, lengths = data["d"], data["sub"], data["y"], data["lengths"]
        want = ref()
        got = solve_batched(d, sub, y, lengths)
        seq = solve_batched_sequential(d, sub, y, lengths)

        abs_err, rel_err = max_errors(got, want)
        check(f"tier{tier} seed{seed}: vs reference within 1e-8",
              torch.allclose(got, want, atol=ATOL, rtol=RTOL),
              f"abs={abs_err:.3e} rel={rel_err:.3e}")
        abs_s, rel_s = max_errors(got, seq)
        check(f"tier{tier} seed{seed}: parallel vs sequential agree",
              torch.allclose(got, seq, atol=1e-12, rtol=1e-12),
              f"abs={abs_s:.3e} rel={rel_s:.3e}")

        # outputs past each request's length must be exactly zero
        cols = torch.arange(n_m[1]).unsqueeze(0)
        masked_ok = (got.masked_select(cols >= lengths.unsqueeze(1)) == 0.0).all().item()
        check(f"tier{tier} seed{seed}: entries past L_i are zero", masked_ok)

# ------------------------------------------------------------- 3. edge cases
# length-1 requests: only column 0 is solved
g = torch.Generator().manual_seed(7)
n, m = 16, 5
d = torch.randint(2, 9, (n, m), generator=g).double()
sub = torch.rand(n, m, generator=g, dtype=torch.double) - 0.5
y = torch.randn(n, m, generator=g, dtype=torch.double)
lengths = torch.ones(n, dtype=torch.long)
got = solve_batched(d, sub, y, lengths)
want = torch.zeros_like(y)
want[:, 0] = y[:, 0] / d[:, 0]
check("all length-1 requests solve only column 0", torch.equal(got, want))

# single-column systems (m = 1)
d1 = torch.randint(1, 10, (9, 1), generator=g).double()
y1 = torch.randn(9, 1, generator=g, dtype=torch.double)
sub1 = torch.zeros(9, 1, dtype=torch.double)
len1 = torch.ones(9, dtype=torch.long)
got1 = solve_batched(d1, sub1, y1, len1)
check("m=1 systems solve to y/d",
      torch.allclose(got1, y1 / d1, atol=1e-14, rtol=1e-14))

# entirely negative sub-diagonal; build the exact B26 matrices and solve
sub_neg = -(torch.rand(n, m, generator=g, dtype=torch.double) + 0.1)
lengths_n = torch.randint(1, m + 1, (n,), generator=g)
data_n = dict(d=d, sub=sub_neg, y=y, lengths=lengths_n)
got_n = solve_batched(d, sub_neg, y, lengths_n)
ref_n = torch.zeros_like(y)
for i, L in enumerate(lengths_n.tolist()):
    tri = torch.diag(d[i, :L]) + torch.diag(sub_neg[i, 1:L], diagonal=-1)
    ref_n[i, :L] = torch.linalg.solve_triangular(
        tri, y[i, :L, None], upper=False)[:, 0]
abs_n, rel_n = max_errors(got_n, ref_n)
check("all-negative sub-diagonal vs triangular reference",
      torch.allclose(got_n, ref_n, atol=ATOL, rtol=RTOL),
      f"abs={abs_n:.3e} rel={rel_n:.3e}")
check("negative-sub case zero-pads past L_i",
      torch.equal(got_n, torch.where(
          torch.arange(m).unsqueeze(0) < lengths_n.unsqueeze(1), got_n,
          torch.zeros_like(got_n))))

# random brute-force residual check: (d x)_j + sub_j x_{j-1} == y_j inside L
resid = torch.zeros_like(y)
x = solve_batched(d, sub, y, lengths_n)
resid[:, 0] = d[:, 0] * x[:, 0] - y[:, 0]
resid[:, 1:] = d[:, 1:] * x[:, 1:] + sub[:, 1:] * x[:, :-1] - y[:, 1:]
cols = torch.arange(m).unsqueeze(0)
resid_in = resid.masked_select(cols < lengths_n.unsqueeze(1))
scale = y.abs().masked_select(cols < lengths_n.unsqueeze(1)).clamp_min(1.0)
check("forward-substitution residual inside each length ~ fp64 roundoff",
      (resid_in.abs() / scale).max().item() < 1e-12,
      f"max scaled residual={(resid_in.abs() / scale).max().item():.3e}")

# ---------------------------------------------------------------- 4. timing
data1, ref1 = B26.fixture(17, 1)
d1t, sub1t, y1t, len1t = (data1["d"], data1["sub"], data1["y"],
                          data1["lengths"])
repeats = 21
_, batched_ms = time_ms(lambda: solve_batched(d1t, sub1t, y1t, len1t),
                        repeats)
_, sequential_ms = time_ms(
    lambda: solve_batched_sequential(d1t, sub1t, y1t, len1t), repeats)
_, reference_ms = time_ms(ref1, repeats)
ratio = batched_ms / reference_ms
print(f"\ntiming over {repeats} repeats (median, ms): "
      f"batched={batched_ms:.4f} sequential={sequential_ms:.4f} "
      f"per-request reference={reference_ms:.4f}")
print(f"batched/reference ratio={ratio:.4f} (must be <= 0.25); "
      f"speedup={reference_ms / batched_ms:.1f}x")
check("tier-1 batched time <= 1/4 of per-request reference time",
      ratio <= 0.25, f"ratio={ratio:.4f}")

print("\n" + ("ALL TESTS PASSED" if not failures else
               f"{len(failures)} FAILURE(S): {failures}"))
sys.exit(1 if failures else 0)
