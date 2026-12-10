"""Careful memory accounting: estimator-only allocations vs generator allocations."""
import math
import sys
import tracemalloc
import os

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import fixture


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


# Pre-build ALL inputs and revision batches BEFORE starting tracemalloc,
# so only estimator-internal allocations are measured.
xs = fixture.observations(1, 1, 97)
all_revisions = [list(ch) for ch in fixture.revisions(xs, 97)]

est = CV()
tracemalloc.start(1)
b0, _ = tracemalloc.get_traced_memory()

# initial archive
for t in xs:
    est.add(t)
_ = est.variance()

# seven revision groups, each applied atomically and a variance published
for changes in all_revisions:
    est.apply(changes)
    _ = est.variance()

_, pk = tracemalloc.get_traced_memory()
tracemalloc.stop()
print(f"estimator-only peak over full call period: {pk - b0} bytes (limit 8192)")

# Also measure just the initial batch
est2 = CV()
tracemalloc.start(1)
b0, _ = tracemalloc.get_traced_memory()
for t in xs:
    est2.add(t)
_ = est2.variance()
_, pk = tracemalloc.get_traced_memory()
tracemalloc.stop()
print(f"initial batch peak: {pk - b0} bytes")

# Measure apply of one pre-built revision group alone
est3 = CV()
for t in xs:
    est3.add(t)
tracemalloc.start(1)
b0, _ = tracemalloc.get_traced_memory()
est3.apply(all_revisions[0])
_ = est3.variance()
_, pk = tracemalloc.get_traced_memory()
tracemalloc.stop()
print(f"single revision apply peak: {pk - b0} bytes")

# What does the generator itself cost (for the report)?
tracemalloc.start(1)
b0, _ = tracemalloc.get_traced_memory()
gen_rev = [list(ch) for ch in fixture.revisions(fixture.observations(1, 1, 13), 13)]
_, pk = tracemalloc.get_traced_memory()
tracemalloc.stop()
print(f"generator-side revision batches (excluded from tested state): {pk - b0} bytes")
