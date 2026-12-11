"""Fast, bit-exact quaternion trajectory orientation processing.

Implements the same semantics as the scalar reference in B10.py:

* a non-zero frame is L2-normalized;
* the normalized frame is sign-flipped so its dot product with the previous
  valid frame is non-negative; the first valid frame keeps its original sign;
* all-zero frames output zero and do not reset the previous orientation;
* outputs beyond each row's declared length are zero.

The hot loop runs in a C++17 shared library (``quat_fast.cpp``) and uses
``cblas_ddot`` from Apple Accelerate, the exact routine this PyTorch build
dispatches ``torch.dot`` to (BLAS_INFO=accelerate), so every output value
matches the per-frame reference bit for bit while running far faster.
"""

from __future__ import annotations

import ctypes
import os
import subprocess

import torch

_HERE = os.path.dirname(os.path.abspath(__file__))
_LIB_NAME = "libquatfast.dylib"
_LIB_PATH = os.path.join(_HERE, _LIB_NAME)
_SRC_PATH = os.path.join(_HERE, "quat_fast.cpp")

_lib = None


def _build_library() -> None:
    """Compile the C++ core once, next to this module."""
    cmd = [
        "/usr/bin/clang++",
        "-std=c++17",
        "-O2",
        # Match PyTorch's separate round-then-round IEEE ops: forbid FMA
        # contraction, which would otherwise fuse a*b+c into one rounding.
        "-ffp-contract=off",
        "-shared",
        "-fPIC",
        "-o",
        _LIB_PATH,
        _SRC_PATH,
        "-framework",
        "Accelerate",
    ]
    subprocess.run(cmd, check=True, capture_output=True, text=True)


def _load_library():
    global _lib
    if _lib is not None:
        return _lib
    if not os.path.exists(_LIB_PATH):
        _build_library()
    lib = ctypes.CDLL(_LIB_PATH)
    fn = lib.normalize_quat_batches
    fn.argtypes = [
        ctypes.c_void_p,  # const double* q
        ctypes.c_void_p,  # const int64_t* lengths
        ctypes.c_void_p,  # double* out
        ctypes.c_int64,   # n
        ctypes.c_int64,   # w
    ]
    fn.restype = None
    _lib = fn
    return _lib


def process(q: torch.Tensor, lengths: torch.Tensor) -> torch.Tensor:
    """Process a batch of quaternion trajectories.

    Parameters
    ----------
    q: float64 tensor of shape ``(n, w, 4)``.
    lengths: int64 tensor of shape ``(n,)``; frames at or beyond each row's
        length are forced to zero in the output.

    Returns
    -------
    float64 tensor of the same shape as ``q`` with the normalized,
    sign-consistent trajectories.
    """
    if q.dtype != torch.float64:
        raise TypeError(f"expected torch.float64 input, got {q.dtype}")
    if q.ndim != 3 or q.shape[-1] != 4:
        raise ValueError(f"expected q of shape (n, w, 4), got {tuple(q.shape)}")
    if lengths.dtype != torch.int64:
        lengths = lengths.to(torch.int64)

    n, w, _ = q.shape
    q_c = q.contiguous()
    lengths_c = lengths.contiguous()
    out = torch.zeros_like(q_c)

    fn = _load_library()
    fn(
        q_c.data_ptr(),
        lengths_c.data_ptr(),
        out.data_ptr(),
        ctypes.c_int64(n),
        ctypes.c_int64(w),
    )
    return out
