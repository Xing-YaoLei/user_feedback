import time

import numpy as np

rng = np.random.default_rng(17)
n = 147000
t = rng.integers(0, 540, n)
y = rng.integers(0, 2, n)
w = rng.integers(0, 20, n)
w[::93] *= 10**7
t[::12] = 2
K = int(t.max()) + 1
yw = y * w


def a_addat():
    mass = np.zeros(K, dtype=np.int64)
    succ = np.zeros(K, dtype=np.int64)
    np.add.at(mass, t, w)
    np.add.at(succ, t, yw)
    return mass, succ


def a_bc():
    mass = np.bincount(t, weights=w, minlength=K)
    succ = np.bincount(t, weights=yw, minlength=K)
    return mass, succ


for f in (a_addat, a_bc):
    ts = []
    for _ in range(50):
        s = time.perf_counter_ns()
        m, sc = f()
        ts.append((time.perf_counter_ns() - s) / 1e6)
    print(f.__name__, "median ms", np.median(ts))

m1, s1 = a_addat()
m2, s2 = a_bc()
print("mass exact match:", np.array_equal(m1, m2.astype(np.int64)))
print("succ exact match:", np.array_equal(s1, s2.astype(np.int64)))
print("max mass", int(m1.max()), "2^53 =", int(2.0**53))
