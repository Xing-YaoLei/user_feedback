"""Fast, stable evaluation of Beta interval probabilities near x = 1.

Problem
-------
For ``X ~ Beta(a, b)`` with integer shape parameters and endpoints
``0 < lo < hi < 1`` both very close to 1, the requested quantity is

    p = P(lo < X < hi) = I_hi(a, b) - I_lo(a, b).

When ``lo`` and ``hi`` are within ~1e-4 of 1, both regularized CDF values
round to 1 in float64 and the direct difference reads as 0.

Method
------
Reflect the axis with ``t = 1 - x`` and rescale by ``r = 1 - lo``:

    r   = 1 - lo
    q   = (1 - hi) / r                # 0 < q < 1
    p   = r^b / B(a, b)
          * sum_{k=0}^{a-1} (-1)^k C(a-1, k) r^k
            * (1 - q**(b+k)) / (b+k).

Because ``a`` is a small integer in the target workload (1..10), the
expansion is an exact finite polynomial (no truncation).  For the narrow
near-1 fixture ``r <= 3e-4`` the alternating terms decrease rapidly, so
float64 evaluation reaches ~1e-14 relative error while a vectorized
NumPy batch (or the optional C++/ctypes core) processes all 96 items in
tens of microseconds.

Public entry point: :func:`solve_batch`.
"""

from __future__ import annotations

import ctypes
import os
import sys
from pathlib import Path
from typing import Sequence

# The task is timed under a fixed single-thread runtime; our kernel issues
# no BLAS calls, but pin the pools anyway when this module is the entry.
for _thread_var in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS",
                    "MKL_NUM_THREADS", "NUMEXPR_NUM_THREADS",
                    "VECLIB_MAXIMUM_THREADS", "BLIS_NUM_THREADS"):
    os.environ.setdefault(_thread_var, "1")

import numpy as np
from scipy.special import gammaln

_HERE = Path(__file__).resolve().parent
_BUILD_DIR = _HERE / "build"


def _lib_name() -> str:
    if sys.platform == "darwin":
        return "libbeta_interval.dylib"
    if sys.platform.startswith("linux"):
        return "libbeta_interval.so"
    if sys.platform == "win32":
        return "beta_interval.dll"
    return "libbeta_interval.ext"


_NATIVE_LIB: ctypes.CDLL | None = None
_NATIVE_TRIED = False


def _load_native() -> ctypes.CDLL | None:
    """Load the compiled C++ core once; return None if unavailable."""
    global _NATIVE_LIB, _NATIVE_TRIED
    if _NATIVE_LIB is not None:
        return _NATIVE_LIB
    if _NATIVE_TRIED:
        return None
    _NATIVE_TRIED = True
    if os.environ.get("BETA_SOLVER_NO_NATIVE") == "1":
        return None
    lib_path = _BUILD_DIR / _lib_name()
    if not lib_path.exists():
        return None
    try:
        lib = ctypes.CDLL(str(lib_path))
        lib.beta_interval_batch.argtypes = [
            ctypes.POINTER(ctypes.c_int),
            ctypes.POINTER(ctypes.c_int),
            ctypes.POINTER(ctypes.c_double),
            ctypes.POINTER(ctypes.c_double),
            ctypes.c_int,
            ctypes.POINTER(ctypes.c_double),
        ]
        lib.beta_interval_batch.restype = ctypes.c_int
        _NATIVE_LIB = lib
        return lib
    except OSError:
        return None


def _numpy_batch(a: np.ndarray, b: np.ndarray,
                 lo: np.ndarray, hi: np.ndarray) -> np.ndarray:
    """Vectorized evaluation of the exact finite series."""
    r = 1.0 - lo
    q = (1.0 - hi) / r

    n_deg = a - 1
    k_max = int(a.max())
    k_idx = np.arange(k_max, dtype=np.int64)          # (K,)

    # Binomial coefficients C(a_i - 1, k), recurrence along k.
    coeff = np.zeros((a.shape[0], k_max), dtype=np.float64)
    coeff[:, 0] = 1.0
    nf = n_deg.astype(np.float64)
    for k in range(1, k_max):
        coeff[:, k] = coeff[:, k - 1] * (nf - k + 1.0) / k

    valid = k_idx[None, :] <= n_deg[:, None]
    signs = np.where((k_idx & 1) == 0, 1.0, -1.0)[None, :]

    r_pow = np.power(r[:, None], k_idx[None, :].astype(np.float64))
    exponent = b[:, None] + k_idx[None, :].astype(np.float64)
    q_pow = np.power(q[:, None], exponent)
    integral = (1.0 - q_pow) / exponent

    terms = signs * coeff * r_pow * integral
    series = np.sum(np.where(valid, terms, 0.0), axis=1)

    # r^b / B(a,b) = exp(b log r + lgamma(a+b) - lgamma(a) - lgamma(b))
    log_pref = (b.astype(np.float64) * np.log(r)
                + gammaln(a + b) - gammaln(a) - gammaln(b))
    pref = np.exp(log_pref)
    return pref * series


def _native_batch(a: np.ndarray, b: np.ndarray,
                  lo: np.ndarray, hi: np.ndarray,
                  lib: ctypes.CDLL) -> np.ndarray:
    n = a.shape[0]
    ai = np.ascontiguousarray(a, dtype=np.int32)
    bi = np.ascontiguousarray(b, dtype=np.int32)
    loi = np.ascontiguousarray(lo, dtype=np.float64)
    hii = np.ascontiguousarray(hi, dtype=np.float64)
    out = np.empty(n, dtype=np.float64)
    rc = lib.beta_interval_batch(
        ai.ctypes.data_as(ctypes.POINTER(ctypes.c_int)),
        bi.ctypes.data_as(ctypes.POINTER(ctypes.c_int)),
        loi.ctypes.data_as(ctypes.POINTER(ctypes.c_double)),
        hii.ctypes.data_as(ctypes.POINTER(ctypes.c_double)),
        n,
        out.ctypes.data_as(ctypes.POINTER(ctypes.c_double)),
    )
    if rc != 0:
        raise RuntimeError(f"beta_interval_batch returned {rc}")
    return out


def solve_batch(a: Sequence[int] | np.ndarray,
                 b: Sequence[int] | np.ndarray,
                 lo: Sequence[float] | np.ndarray,
                 hi: Sequence[float] | np.ndarray,
                 backend: str = "auto") -> list[float]:
    """Return ``P(lo_i < X_i < hi_i)`` for each Beta(a_i, b_i).

    Parameters
    ----------
    a, b : integer shape parameters, broadcast-free equal-length arrays.
    lo, hi : probability-axis endpoints with ``0 < lo < hi < 1``.
    backend : ``"auto"`` (C++ core when available, else NumPy),
              ``"native"`` or ``"numpy"``.

    The returned value is a plain ``list[float]``; array conversion and
    result assembly are part of the call so batch timing from resident
    inputs covers the whole preparation/output path.
    """
    a_arr = np.asarray(a, dtype=np.int64)
    b_arr = np.asarray(b, dtype=np.int64)
    lo_arr = np.asarray(lo, dtype=np.float64)
    hi_arr = np.asarray(hi, dtype=np.float64)
    if a_arr.shape != b_arr.shape or a_arr.shape != lo_arr.shape or \
            a_arr.shape != hi_arr.shape or a_arr.ndim != 1:
        raise ValueError("a, b, lo, hi must be equal-length 1-D arrays")

    if backend == "auto":
        lib = _load_native()
        if lib is not None:
            return _native_batch(a_arr, b_arr, lo_arr, hi_arr, lib).tolist()
        return _numpy_batch(a_arr, b_arr, lo_arr, hi_arr).tolist()
    if backend == "native":
        lib = _load_native()
        if lib is None:
            raise RuntimeError("native backend requested but core is unavailable")
        return _native_batch(a_arr, b_arr, lo_arr, hi_arr, lib).tolist()
    if backend == "numpy":
        return _numpy_batch(a_arr, b_arr, lo_arr, hi_arr).tolist()
    raise ValueError(f"unknown backend {backend!r}")


def backend_name() -> str:
    """Name of the backend an ``auto`` call will use."""
    if os.environ.get("BETA_SOLVER_NO_NATIVE") == "1":
        return "numpy"
    return "native" if _load_native() is not None else "numpy"


def main(argv: list[str] | None = None) -> int:
    """Small CLI replaying the S02 fixture and printing our readings."""
    import argparse
    import json
    import time

    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("tier", type=int, choices=(0, 1, 2), nargs="?", default=1)
    p.add_argument("seed", type=int, nargs="?", default=17)
    p.add_argument("--repeats", type=int, default=1)
    p.add_argument("--backend", choices=("auto", "native", "numpy"),
                 default="auto")
    args = p.parse_args(argv)

    from S02 import fixture
    rng = np.random.default_rng(args.seed)
    data, _reference = fixture(rng, args.tier)
    a, b, lo, hi = data["a"], data["b"], data["lo"], data["hi"]

    readings = []
    values = None
    for _ in range(args.repeats):
        t0 = time.perf_counter_ns()
        values = solve_batch(a, b, lo, hi, backend=args.backend)
        readings.append((time.perf_counter_ns() - t0) / 1e6)
    report = {
        "shape": [len(values)],
        "values": values,
        "solve_ms_median": float(np.median(readings)),
        "backend": backend_name() if args.backend == "auto" else args.backend,
    }
    print(json.dumps(report, ensure_ascii=False, allow_nan=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
