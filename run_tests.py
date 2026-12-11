#!/usr/bin/env python3
"""Local test entry point for AI-20261211-B30.

Run with the pinned interpreter:
    /Users/.../runtime/bin/python -I run_tests.py

Checks, in order:
  1. exact agreement with the shipped B30.py reference on tier 0 / tier 1 /
     tier 2 for several seeds;
  2. exact agreement with an independent pure-Python integer oracle on
     hand-built adversarial inputs (sign cancellation, fully empty cells,
     exact half-way means, singleton groups, ragged group sizes, large
     magnitudes that leave the float32 fast path);
  3. output contract (shape, dtype, empty-cell zeros);
  4. the batch timing budget: median solve time <= reference median / 5.
"""

from __future__ import annotations

import json
import os
import sys
from statistics import median
from time import perf_counter_ns

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import numpy as np
import torch

import B30
import solution

torch.set_num_threads(1)
N_GROUPS = 6
FAILS = []


def check(name, cond, detail=""):
    status = "PASS" if cond else "FAIL"
    print(f"[{status}] {name}" + (f"  {detail}" if detail else ""))
    if not cond:
        FAILS.append(name)


# ---------------------------------------------------------------- oracle ---

def oracle(a, used, group, n_groups=N_GROUPS):
    """Independent pure-integer oracle: round half away from zero, 0 if empty."""
    n, m, w = a.shape
    out = np.zeros((n, n_groups, w), dtype=np.int64)
    for i in range(n):
        for j in range(n_groups):
            for t in range(w):
                total = 0
                count = 0
                for s in range(m):
                    if group[i][s] == j and used[i][s][t]:
                        total += int(a[i][s][t])
                        count += 1
                if count == 0:
                    out[i, j, t] = 0
                    continue
                # floor((|total| + count/2) / count) with integers
                mag = (2 * abs(total) + count) // (2 * count)
                out[i, j, t] = mag if total >= 0 else -mag
    return out


def as_inputs(a, used, group):
    return {"a": torch.as_tensor(a), "used": torch.as_tensor(used),
            "group": torch.as_tensor(group)}


# ------------------------------------------------------------ fixtures -----

def tier_inputs(seed, tier):
    fx, ref = B30.fixture(seed, tier)
    inputs = {k: fx[k] for k in ("a", "used", "group")}
    return inputs, ref


def adversarial_cases():
    """Deterministic small cases stressing the stated edge conditions."""
    cases = []

    rng = np.random.default_rng(20261211)

    # 1) heavy sign cancellation + fully empty cells, small ragged groups
    n, m, w = 4, 11, 7
    a = rng.integers(-13, 14, size=(n, m, w)).astype(np.int64)
    used = rng.random((n, m, w)) > 0.35
    group = rng.integers(0, N_GROUPS, size=(n, m)).astype(np.int64)
    cases.append(("random-signed-ragged", a, used, group))

    # 2) every cell empty: mask all False
    cases.append(("all-invalid", a, np.zeros_like(used), group))

    # 3) singleton groups: each group holds exactly one sensor
    m2 = N_GROUPS * 3
    a3 = rng.integers(-9, 10, size=(2, m2, 5)).astype(np.int64)
    u3 = rng.random((2, m2, 5)) > 0.25
    g3 = np.tile(np.arange(N_GROUPS * 3) % N_GROUPS, (2, 1)).astype(np.int64)
    cases.append(("singleton-groups", a3, u3, g3))

    # 4) exact half-way means, both signs: counts 2,4,6 with odd/even sums
    a4 = np.array([[[1, -1, 3, -3, 5, 7]]], dtype=np.int64)          # 1x1x6
    u4 = np.ones_like(a4, dtype=bool)
    g4 = np.zeros((1, 1), dtype=np.int64)
    cases.append(("single-sensor-no-ties", a4, u4, g4))

    # two sensors per group, sums odd -> mean exactly x.5
    a5 = np.array([[[1, 2], [2, 3]]], dtype=np.int64)
    u5 = np.ones((1, 2, 2), dtype=bool)
    g5 = np.zeros((1, 2), dtype=np.int64)
    cases.append(("tie-half", a5, u5, g5))

    # negative tie: (-1 + -2) / 2 = -1.5 -> -2
    a6 = np.array([[[-1, -2], [-2, -3]]], dtype=np.int64)
    cases.append(("tie-half-negative", a6, u5.copy(), g5.copy()))

    # 5) one valid observation in a group alongside invalid siblings
    a7 = np.array([[[4, -7, 0], [99, 99, 99]]], dtype=np.int64)
    u7 = np.array([[[True, True, False], [False, False, False]]])
    g7 = np.zeros((1, 2), dtype=np.int64)
    cases.append(("single-valid-obs", a7, u7, g7))

    # 6) mean rounds to zero and sign of zero must be +0 not -0
    a8 = np.array([[[1, -1, 2, -2], [-1, 1, -2, 2]]], dtype=np.int64)
    u8 = np.ones((1, 2, 4), dtype=bool)
    cases.append(("round-to-zero", a8, u8, g5.copy()))

    # 7) magnitudes that exceed the float32 exact-integer range
    a9 = rng.integers(-(10 ** 7), 10 ** 7, size=(3, 40, 9)).astype(np.int64)
    u9 = rng.random((3, 40, 9)) > 0.2
    g9 = rng.integers(0, N_GROUPS, size=(3, 40)).astype(np.int64)
    cases.append(("beyond-float32", a9, u9, g9))

    # 8) magnitudes that exceed the float64 exact-integer range
    a10 = rng.integers(-(2 ** 58), 2 ** 58, size=(2, 9, 4)).astype(np.int64)
    u10 = rng.random((2, 9, 4)) > 0.3
    g10 = rng.integers(0, N_GROUPS, size=(2, 9)).astype(np.int64)
    cases.append(("beyond-float64", a10, u10, g10))

    # 9) int32 / int16 inputs and non-contiguous (transposed) storage
    a11 = np.ascontiguousarray(rng.integers(-20, 21, size=(3, 8, 6))).astype(np.int32)
    u11 = rng.random((3, 8, 6)) > 0.3
    g11 = rng.integers(0, N_GROUPS, size=(3, 8)).astype(np.int64)
    cases.append(("int32", a11, u11, g11))
    cases.append(("int16", a11.astype(np.int16), u11, g11))

    a12 = rng.integers(-20, 21, size=(6, 8, 3)).astype(np.int64).transpose(0, 2, 1)
    u12 = (rng.random((6, 8, 3)) > 0.3).transpose(0, 2, 1)
    g12 = rng.integers(0, N_GROUPS, size=(6, 3)).astype(np.int64)
    check_contig = not a12.flags["C_CONTIGUOUS"]
    cases.append(("non-contiguous", a12, u12, g12))
    assert check_contig

    # 10) one group never used at all
    g13 = np.zeros((1, 4), dtype=np.int64)
    g13[0, 2:] = 3
    a13 = np.array([[[5, -6], [7, 8], [1, 2], [-3, 4]]], dtype=np.int64)
    cases.append(("unused-groups", a13, np.ones((1, 4, 2), dtype=bool), g13))

    # 11) single sensor, single axis, single group
    cases.append(("degenerate-1x1x1",
                  np.array([[[-7]]], dtype=np.int64),
                  np.array([[[True]]]), np.zeros((1, 1), dtype=np.int64)))

    # 12) exact ties at every count from 1 to 6 (c//2 half handling)
    tie_a, tie_u, tie_g = [], [], []
    for c in range(1, 7):
        row = [2 * k - (c - 1) for k in range(c)]      # sum = 0
        row = [v + 1 for v in row]                     # sum = c -> mean exactly 1
        tie_a.append(row)
        tie_u.append([True] * c)
        tie_g.append(0)
    width = max(len(r) for r in tie_a)
    A = np.zeros((1, len(tie_a), width), dtype=np.int64)
    U = np.zeros((1, len(tie_a), width), dtype=bool)
    for s, (r, u) in enumerate(zip(tie_a, tie_u)):
        A[0, s, :len(r)] = r
        U[0, s, :len(r)] = u
    cases.append(("ties-count-1-to-6", A, U, np.zeros((1, len(tie_a)), dtype=np.int64)))

    return cases


# --------------------------------------------------------------- suites ----

def test_reference_agreement():
    for tier in (0, 1, 2):
        for seed in (17, 1, 20261211, 99):
            inputs, ref = tier_inputs(seed, tier)
            got = solution.solve(inputs)
            want = ref().numpy()
            ok = np.array_equal(got, want)
            check(f"reference tier={tier} seed={seed}", ok,
                  f"shape={tuple(got.shape)}")
    inputs, ref = tier_inputs(17, 1)
    want = ref().numpy()
    check("reference tier=1 dtype", solution.solve(inputs).dtype == want.dtype,
          str(solution.solve(inputs).dtype))
    check("result size is 468 per record", want.size == 310 * 6 * 43)


def test_contract():
    inputs, _ = tier_inputs(17, 0)
    got = solution.solve(inputs)
    check("contract tier0 shape", got.shape == (6, 6, 13), str(got.shape))
    check("contract tier0 values", got.ravel()[:12].tolist() ==
          [-3, -11, -2, 2, -4, 11, 4, 3, -4, 1, -1, 0],
          str(got.ravel()[:12].tolist()))
    check("contract dtype int64", got.dtype == np.int64, str(got.dtype))

    # empty cells really are zero, non-empty cells are not coerced to zero
    a = np.array([[[5, 5]], [[-4, -4]]], dtype=np.int64)
    used = np.array([[[True, False]], [[True, True]]])
    group = np.zeros((2, 1), dtype=np.int64)
    out = solution.solve(as_inputs(a, used, group))
    check("empty cell -> 0", out[0, 0, 1] == 0, str(out[0, 0, 1]))
    check("non-empty cell kept", out[1, 0, 0] == -4 and out[1, 0, 1] == -4,
          str(out[1, 0].tolist()))


def test_adversarial():
    for name, a, used, group in adversarial_cases():
        want = oracle(a, used, group)
        got = solution.run(as_inputs(a, used, group)).numpy()
        ok = np.array_equal(got, want) and got.dtype == np.int64
        detail = ""
        if not ok:
            bad = np.argwhere(got != want)[:3]
            detail = "; ".join(
                f"@{tuple(int(x) for x in idx)} got={got[tuple(idx)]} "
                f"want={want[tuple(idx)]}" for idx in bad)
        check(f"adversarial {name}", ok, detail)


def test_half_rounding_rule():
    # mean 2.5 -> 3, -2.5 -> -3, 1.5 -> 2, -1.5 -> -2, 0.5 -> 1, -0.5 -> -1
    pairs = [((1, 4), 3), ((-1, -4), -3), ((0, 3), 2), ((0, -3), -2),
             ((0, 1), 1), ((0, -1), -1)]
    for vals, want in pairs:
        a = np.array(vals, dtype=np.int64).reshape(1, 2, 1)
        used = np.ones((1, 2, 1), dtype=bool)
        got = int(solution.solve(as_inputs(a, used, np.zeros((1, 2), dtype=np.int64)))[0, 0, 0])
        check(f"half-away-from-zero {vals} -> {want}", got == want, f"got={got}")

    # a half that is exactly representable only as an integer division
    a = np.array([[[3, 3, 3], [3, 3, 3], [0, 0, 0]]], dtype=np.int64)
    used = np.array([[[True, True, True], [True, True, True], [False, False, False]]])
    got = solution.solve(as_inputs(a, used, np.zeros((1, 3), dtype=np.int64)))
    check("mean of 3+3+3 over 3 is 3", got[0, 0].tolist() == [3, 3, 3],
          str(got[0, 0].tolist()))


def test_precision_boundaries():
    """The float32 fast path must stay bit-exact up to its stated bound."""
    for maxabs in (13, 116508, 116509, 200000):
        n, m, w = 2, 144, 3
        rng = np.random.default_rng(5)
        a = rng.integers(-maxabs, maxabs + 1, size=(n, m, w)).astype(np.int64)
        used = np.ones((n, m, w), dtype=bool)
        group = np.zeros((n, m), dtype=np.int64)
        want = oracle(a, used, group)
        got = solution.solve(as_inputs(a, used, group))
        check(f"precision boundary maxabs={maxabs}", np.array_equal(got, want),
              f"m*maxabs={m * maxabs}")

    # wide magnitudes force the int64 fallback; it must also be exact
    for maxabs in (2 ** 30, 2 ** 58):
        n, m, w = 2, 6, 3
        rng = np.random.default_rng(7)
        a = rng.integers(-maxabs, maxabs, size=(n, m, w), dtype=np.int64)
        used = np.ones((n, m, w), dtype=bool)
        group = np.zeros((n, m), dtype=np.int64)
        want = oracle(a, used, group)
        got = solution.solve(as_inputs(a, used, group))
        check(f"exact fallback maxabs={maxabs}", np.array_equal(got, want))


def test_weighted_mask():
    """B30 multiplies by ``used`` and counts it, so a 0/1-weighted mask works."""
    a = np.array([[[1, 2], [3, 4]]], dtype=np.int64)
    used = np.array([[[2, 0], [1, 3]]], dtype=np.int64)
    group = np.array([[0, 0]], dtype=np.int64)
    row = np.array([1 * 2 + 3 * 1, 2 * 0 + 4 * 3])
    cnt = np.array([2 + 1, 0 + 3])
    want = np.where(cnt > 0, np.sign(row) * ((np.abs(row) + cnt // 2) // np.maximum(cnt, 1)), 0)
    got = solution.solve(as_inputs(a, used, group))
    check("weighted mask matches a*used semantics",
          got[0, 0].tolist() == want.tolist(),
          f"got={got[0, 0].tolist()} want={want.tolist()}")


def test_argument_forms():
    inputs, ref = tier_inputs(17, 0)
    want = ref().numpy()
    forms = {
        "dict": lambda: solution.solve(inputs),
        "tuple": lambda: solution.solve((inputs["a"], inputs["used"], inputs["group"])),
        "separate": lambda: solution.solve(inputs["a"], used=inputs["used"],
                                           group=inputs["group"]),
        "numpy": lambda: solution.solve({k: v.numpy() for k, v in inputs.items()}),
    }
    for name, fn in forms.items():
        got = fn()
        check(f"input form {name}", np.array_equal(got, want), str(got.shape))
    out = solution.run(inputs)
    check("run() returns int64 torch tensor",
          isinstance(out, torch.Tensor) and out.dtype == torch.int64,
          f"{type(out).__name__}/{out.dtype}")


def test_degenerate_shapes():
    """Zero-length sensor/axis/record extents must keep the documented shape."""
    for shape, gshape in (((3, 0, 4), (3, 0)), ((3, 5, 0), (3, 5)),
                          ((0, 4, 2), (0, 4))):
        a = np.zeros(shape, dtype=np.int64)
        used = np.zeros(shape, dtype=bool)
        group = np.zeros(gshape, dtype=np.int64)
        out = solution.solve(as_inputs(a, used, group))
        n, w = shape[0], shape[2]
        check(f"degenerate shape {shape}", out.shape == (n, N_GROUPS, w)
              and out.dtype == np.int64 and not out.any(), str(out.shape))

    # a group id outside [0, n_groups) is a hard error, not silent garbage
    try:
        solution.solve(as_inputs(np.zeros((1, 2, 1), np.int64),
                                 np.ones((1, 2, 1), bool),
                                 np.array([[7, 0]], np.int64)))
        ok = False
    except ValueError:
        ok = True
    check("out-of-range group id rejected", ok)


def timeit(fn, repeats):
    readings = []
    for _ in range(repeats):
        start = perf_counter_ns()
        fn()
        readings.append((perf_counter_ns() - start) / 1e6)
    return median(readings)


def test_performance():
    inputs, ref = tier_inputs(17, 1)
    n, w = inputs["a"].shape[0], inputs["a"].shape[2]

    # warm up both sides so early lazy initialisation does not skew medians
    solution.solve(inputs)
    ref()

    ref_ms = timeit(ref, 9)
    sol_ms = timeit(lambda: solution.solve(inputs), 15)
    ratio = sol_ms / ref_ms
    print(f"       reference median {ref_ms:.3f} ms | "
          f"solution median {sol_ms:.3f} ms | ratio {ratio:.4f} "
          f"(budget <= 0.2)")

    check("timing budget (<= 1/5 of reference)", ratio <= 0.2,
          f"ratio={ratio:.4f}")
    check("single-thread torch", torch.get_num_threads() == 1,
          str(torch.get_num_threads()))
    print(f"       workload: {n} records x {inputs['a'].shape[1]} sensors x "
          f"{w} axes, {n * 6 * w} result cells")


def main():
    print(f"python {sys.version.split()[0]}, numpy {np.__version__}, "
          f"torch {torch.__version__}")
    test_contract()
    test_half_rounding_rule()
    test_adversarial()
    test_precision_boundaries()
    test_weighted_mask()
    test_argument_forms()
    test_degenerate_shapes()
    test_reference_agreement()
    test_performance()
    print()
    if FAILS:
        print(f"FAILED {len(FAILS)}: " + ", ".join(FAILS))
        return 1
    print("ALL TESTS PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
