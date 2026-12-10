"""Test cancellation-free 1-R^2 formulas."""
import math
import sys
import os

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fixture
from explore2 import dec_sin_cos
from decimal import Decimal as D, getcontext

getcontext().prec = 80


def dec_v(xs):
    sx = sy = D(0)
    for t in xs:
        if isinstance(t, tuple):
            t = t[1]
        s, c = dec_sin_cos(D(float(t)))
        sx += c
        sy += s
    n = D(len(xs))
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
    """Anchor frame; cancellation-free final formula.

    R^2 = (1-qn)^2 + pn^2;  1-R^2 = 2*qn - qn^2 - pn^2  (no subtraction near 1).
    V = (1-R^2)/(1+R), R = sqrt(R2).
    """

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
        one_minus_R2 = 2.0 * qn - qn * qn - pn * pn
        if one_minus_R2 <= 0.0:
            return 0.0
        R = math.sqrt(max(0.0, (1.0 - qn) ** 2 + pn * pn))
        return one_minus_R2 / (1.0 + R)


cases = [
    (0, 0, 13, 0.9848348858909637),
    (1, 0, 13, 1.5709793847169736e-06),
    (0, 1, 13, 3.9274498440351817e-07),
    (1, 1, 13, 3.7455084846328986e-13),
    (1, 1, 61, 3.577779220754624e-13),
    (1, 1, 97, 3.8396477183322914e-13),
]
worst = 0.0
for a, b, seed, exp in cases:
    xs = fixture.observations(a, b, seed)
    est = CV()
    for t in xs:
        est.add(t)
    got = est.variance()
    rel = abs(got - exp) / exp
    worst = max(worst, rel)
    print(f"({a},{b},{seed}) got={got:.17g} rel={rel:.3e} dec_rel={abs(dec_v(xs)-exp)/exp:.2e}")
print("worst:", worst)

rev_expected = [
    3.7455084846328986e-13,
    3.747776090161232e-13,
    3.698288934219346e-13,
    3.737978770108498e-13,
    3.752314554597425e-13,
    3.759767233742379e-13,
    3.7923586602783357e-13,
    3.808321483105715e-13,
]
xs = fixture.observations(1, 1, 13)
est = CV()
for t in xs:
    est.add(t)
vals = [est.variance()]
for changes in fixture.revisions(xs, 13):
    est.apply(changes)
    vals.append(est.variance())
worst = 0.0
for k, (got, exp) in enumerate(zip(vals, rev_expected)):
    rel = abs(got - exp) / exp
    worst = max(worst, rel)
    print(f"rev{k}: got={got:.17g} rel={rel:.3e}")
print("worst rev:", worst)
