"""Stress: many seeds, extreme weights, and a SciPy independent oracle."""
import sys
from pathlib import Path

import numpy as np
from scipy.optimize import isotonic_regression

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from isotonic import isotonic_calibration  # noqa: E402

WORKSPACE = HERE.parent
import importlib.util

spec = importlib.util.spec_from_file_location("s20_baseline", WORKSPACE / "S20.py")
s20 = importlib.util.module_from_spec(spec)
spec.loader.exec_module(s20)

mismatch = 0
for seed in range(30):
    rng = np.random.default_rng(seed)
    data, reference = s20.fixture(rng, 1)
    t, y, w = data["t"], data["y"], data["w"]
    got = isotonic_calibration(t, y, w)
    ref = np.asarray(reference())
    if not np.array_equal(got, ref):
        mismatch += 1
        print("MISMATCH seed", seed)
print("30 full-tier seeds vs reference, mismatches:", mismatch)

# SciPy 1.13 oracle on per-tier empirical rates with positive mass.
rng = np.random.default_rng(7)
data, _ = s20.fixture(rng, 1)
t, y, w = data["t"], data["y"], data["w"]
K = int(t.max()) + 1
mass = np.zeros(K, dtype=np.int64)
succ = np.zeros(K, dtype=np.int64)
np.add.at(mass, t, w)
np.add.at(succ, t, y * w)
active = mass > 0
raw = (succ[active] / mass[active]).astype(np.float64)
oracle = isotonic_regression(raw, weights=mass[active].astype(np.float64)).x
got = isotonic_calibration(t, y, w)
rel = np.max(np.abs(got - oracle) / np.maximum(np.abs(oracle), 1e-300))
print("max rel err vs scipy.optimize.isotonic_regression:", f"{rel:.3e}")

# Extreme weights: exact integer aggregation must survive. Note w.sum()
# (~1.8e19) exceeds 2^63, so the expected ratio is checked with Python ints.
t = np.array([0, 1, 2, 3], dtype=np.int64)
y = np.array([1, 0, 1, 0], dtype=np.int64)
w = np.array([9_000_000_000_000_000_000, 1, 1, 9_000_000_000_000_000_000], dtype=np.int64)
got = isotonic_calibration(t, y, w)
# raw rates: 1.0, 0.0, 1.0, 0.0 -> everything pools to the overall mean.
total_s = sum(int(a * b) for a, b in zip(y.tolist(), w.tolist(), strict=True))
total_m = sum(int(x) for x in w.tolist())
# Python int/int true-divides to float64; compare against the float64 cast.
ok_extreme = (
    all(abs(p - (total_s / total_m)) <= 1e-12 for p in got) and len(got) == 4
)
print("extreme-weight pooled value:", got.tolist(),
      "exact mean (float64):", total_s / total_m, "->", "OK" if ok_extreme else "FAIL")

# Very large synthetic fixture for timing robustness (500k records).
rng = np.random.default_rng(3)
n = 500_000
t = rng.integers(0, 1000, n)
y = rng.integers(0, 2, n)
w = rng.integers(0, 20, n)
w[::93] *= 10**7
import time

ts = []
for _ in range(10):
    s = time.perf_counter_ns()
    out = isotonic_calibration(t, y, w)
    ts.append((time.perf_counter_ns() - s) / 1e6)
print("500k-record median ms:", np.median(ts), "outputs:", out.shape[0],
      "non-decreasing:", bool(np.all(np.diff(out) >= 0)))
