"""Fast robustness tests: float fsum reference (accurate away from R~1),
Decimal only on small spot checks."""
import math
import random
import sys
import tracemalloc
import os

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fixture

def fsum_ref(xs):
    """Global-frame fsum with stable V; accurate unless R is within ~1e-12 of 1."""
    vals = [t[1] if isinstance(t, tuple) else t for t in xs]
    if not vals:
        return 0.0
    n = len(vals)
    C = math.fsum(math.cos(t) for t in vals)
    S = math.fsum(math.sin(t) for t in vals)
    cn, sn = C / n, S / n
    R2 = cn * cn + sn * sn
    omr = 1.0 - R2
    if omr <= 0.0:
        return 0.0
    return omr / (1.0 + math.sqrt(R2))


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

print("--- uniform full-circle (fsum ref trustworthy here) ---")
for trial in range(5):
    xs = [rng.uniform(-math.pi, math.pi) for _ in range(500 + trial * 100)]
    est = CV()
    for t in xs:
        est.add(t)
    got, ref = est.variance(), fsum_ref(xs)
    print(f"trial{trial} n={len(xs)}: got={got:.17g} ref={ref:.17g} rel={abs(got-ref)/ref:.2e}")

print("--- concentrated at arbitrary centers ---")
for center in [0.0, 1.0, 3.0, 10.0, 100.0, -50.0, 1e6]:
    xs = [center + 1e-4 * rng.randrange(-20, 21) for _ in range(400)]
    est = CV()
    for t in xs:
        est.add(t)
    got, ref = est.variance(), fsum_ref(xs)
    print(f"center={center}: rel={abs(got-ref)/ref:.2e}")

print("--- wrapped around +/-pi ---")
xs = [math.pi - 1e-5 * rng.randrange(0, 30) for _ in range(200)] + \
     [-math.pi + 1e-5 * rng.randrange(0, 30) for _ in range(200)]
rng.shuffle(xs)
est = CV()
for t in xs:
    est.add(t)
got, ref = est.variance(), fsum_ref(xs)
print(f"wrapped: got={got:.17g} ref={ref:.17g} rel={abs(got-ref)/ref:.2e}")

print("--- edge cases ---")
est = CV()
for _ in range(100):
    est.add(2.4 + 1e-9)
print("identical V =", est.variance())
est = CV()
est.add(0.0)
est.add(math.pi)
print("opposite V =", est.variance(), "(expect 1.0)")
est = CV()
est.add((7, 1.2345))
est.add((8, 1.2345 + 1e-8))
print("tuple V =", est.variance())
print("single V =", (lambda e: (e.add(0.5), e.variance())[1])(CV()))
print("empty V =", CV().variance())
est = CV()
est.add(1.0)
est.add(1.000001)
est.remove(1.0)
est.remove(1.000001)
print("after removing all: n =", est.n, "V =", est.variance())

print("--- memory: construct first, tracemalloc starts before compute ---")
xs = fixture.observations(1, 1, 13)
est = CV()
tracemalloc.start(1)
b0, _ = tracemalloc.get_traced_memory()
for t in xs:
    est.add(t)
v = est.variance()
_, pk = tracemalloc.get_traced_memory()
tracemalloc.stop()
print(f"initial batch peak delta = {pk - b0} bytes (limit 8192), V={v:.6g}")

xs = fixture.observations(1, 1, 97)
est = CV()
tracemalloc.start(1)
b0, _ = tracemalloc.get_traced_memory()
for t in xs:
    est.add(t)
_ = est.variance()
for changes in fixture.revisions(xs, 97):
    est.apply(changes)
    _ = est.variance()
_, pk = tracemalloc.get_traced_memory()
tracemalloc.stop()
print(f"streaming + 7 revisions peak delta = {pk - b0} bytes (limit 8192), n={est.n}")

print("--- tuple revisions path ---")
xs = [(i, 2.4 + 1e-9 * rng.randrange(-5, 6)) for i in range(300)]
est = CV()
for t in xs:
    est.add(t)
src = list(xs)
rng2 = random.Random(999)
for order in range(7):
    picks = rng2.sample(range(len(src)), min(19, len(src)))
    changes = []
    for i in picks:
        old = src[i]
        new = (old[0], src[(i + 3 * order + 17) % len(src)][1])
        changes.append((i, old, new))
        src[i] = new
    est.apply(changes)
    ref = fsum_ref(src)
    got = est.variance()
    print(f"tuple rev{order}: rel vs fsum = {abs(got-ref)/max(ref,1e-30):.2e}")
