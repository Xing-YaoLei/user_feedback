"""Robustness tests: wide/uniform/wrapped angles, tuples, edge cases, memory."""
import math
import random
import sys
import tracemalloc
import os

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fixture
from explore2 import dec_sin_cos
from decimal import Decimal as D, getcontext

getcontext().prec = 80


def dec_v(xs):
    sx = sy = D(0)
    m = 0
    for t in xs:
        if isinstance(t, tuple):
            t = t[1]
        s, c = dec_sin_cos(D(float(t)))
        sx += c
        sy += s
        m += 1
    if m == 0:
        return 0.0
    n = D(m)
    R = (sx * sx + sy * sy).sqrt() / n
    return float(D(1) - R)


def kahan(total, comp, v):
    t = total + v
    if abs(total) >= abs(v):
        comp += (total - t) + v
    else:
        comp += (v - t) + total
    return t, comp


class CV:
    __slots__ = ("n", "a", "P", "pc", "Q", "qc")

    def __init__(self):
        self.n = 0
        self.a = 0.0
        self.P = 0.0
        self.pc = 0.0
        self.Q = 0.0
        self.qc = 0.0

    def _terms(self, theta):
        if isinstance(theta, tuple):
            theta = theta[1]
        d = float(theta) - self.a
        if abs(d) < 0.125:
            d2 = d * d
            s = d - (d * d2) / 6.0 + (d * d2 * d2) / 120.0
        else:
            s = math.sin(d)
        h = math.sin(0.5 * d)
        q = 2.0 * h * h
        return s, q

    def _change(self, theta, sign):
        if self.n == 0 and sign > 0:
            if isinstance(theta, tuple):
                theta = theta[1]
            self.a = float(theta)
        s, q = self._terms(theta)
        if sign > 0:
            self.P, self.pc = kahan(self.P, self.pc, s)
            self.Q, self.qc = kahan(self.Q, self.qc, q)
            self.n += 1
        else:
            self.P, self.pc = kahan(self.P, self.pc, -s)
            self.Q, self.qc = kahan(self.Q, self.qc, -q)
            self.n -= 1

    def add(self, t):
        self._change(t, 1)

    def remove(self, t):
        self._change(t, -1)

    def apply(self, changes):
        for _i, old, new in changes:
            self.remove(old)
            self.add(new)

    def variance(self):
        if self.n == 0:
            return 0.0
        P = self.P + self.pc
        Q = self.Q + self.qc
        pn = P / self.n
        qn = Q / self.n
        omr2 = 2.0 * qn - qn * qn - pn * pn
        if omr2 <= 0.0:
            return 0.0
        R = math.sqrt(max(0.0, (1.0 - qn) ** 2 + pn * pn))
        return omr2 / (1.0 + R)


rng = random.Random(12345)

# 1. uniform angles over full circle
for trial in range(5):
    xs = [rng.uniform(-math.pi, math.pi) for _ in range(500 + trial * 100)]
    est = CV()
    for t in xs:
        est.add(t)
    got, truth = est.variance(), dec_v(xs)
    rel = abs(got - truth) / truth if truth else abs(got - truth)
    print(f"uniform trial{trial}: got={got:.17g} dec={truth:.17g} rel={rel:.2e}")

# 2. concentrated but at arbitrary large centers
for center in [0.0, 1.0, 3.0, 10.0, 100.0, -50.0, 1e6]:
    xs = [center + 1e-6 * rng.randrange(-20, 21) for _ in range(400)]
    est = CV()
    for t in xs:
        est.add(t)
    got, truth = est.variance(), dec_v(xs)
    rel = abs(got - truth) / truth if truth else abs(got - truth)
    print(f"center={center}: rel={rel:.2e} got={got:.6g}")

# 3. wrapped around +/-pi (anchor at one edge)
xs = [math.pi - 1e-7 * rng.randrange(0, 30) for _ in range(200)] + \
     [-math.pi + 1e-7 * rng.randrange(0, 30) for _ in range(200)]
rng.shuffle(xs)
est = CV()
for t in xs:
    est.add(t)
got, truth = est.variance(), dec_v(xs)
print(f"wrapped +/-pi: got={got:.6g} dec={truth:.6g} rel={abs(got-truth)/truth:.2e}")

# 4. identical values (zero variance)
est = CV()
for _ in range(100):
    est.add(2.4 + 1e-9)
print("identical: V =", est.variance(), "(expect 0.0 or tiny nonneg)")

# 5. two distinct values
est = CV()
est.add(0.0)
est.add(math.pi)  # opposite
print("two opposite: V =", est.variance(), "(expect 1.0)")

# 6. tuple labeled input
est = CV()
est.add((7, 1.2345))
est.add((8, 1.2345 + 1e-8))
print("tuple labeled: V =", est.variance())

# 7. single element
est = CV()
est.add(0.5)
print("single: V =", est.variance(), "(expect 0.0)")
print("empty: V =", CV().variance())

# 8. remove down to zero then re-add
est = CV()
est.add(1.0)
est.add(1.000001)
est.remove(1.0)
est.remove(1.000001)
print("after all removed: n =", est.n, "V =", est.variance())

# 9. large n memory test
xs = fixture.observations(1, 1, 13)
est = CV()
tracemalloc.start()
base_cur, base_peak = tracemalloc.get_traced_memory()
for t in xs:
    est.add(t)
_ = est.variance()
cur, peak = tracemalloc.get_traced_memory()
tracemalloc.stop()
print(f"memory over full run: peak delta = {peak - base_peak} bytes (limit 8192)")

# 10. long-running streaming with interleaved revisions (state stays scalar)
xs = fixture.observations(1, 1, 97)
est = CV()
tracemalloc.start()
b0, _ = tracemalloc.get_traced_memory()
for t in xs:
    est.add(t)
v0 = est.variance()
for changes in fixture.revisions(xs, 97):
    est.apply(changes)
    _ = est.variance()
_, pk = tracemalloc.get_traced_memory()
tracemalloc.stop()
print(f"streaming+7 revisions peak delta = {pk - b0} bytes (limit 8192), final n={est.n}")
