"""Numerical exploration for circular variance with near-coincident phases."""
import math
import sys
import os

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import fixture


def naive_circular_variance(xs):
    """1 - |mean unit vector|, direct float summation (the 'biased' baseline)."""
    sx = sy = 0.0
    for t in xs:
        sx += math.cos(t)
        sy += math.sin(t)
    r = math.hypot(sx, sy) / len(xs)
    return 1.0 - r


class StreamingCV:
    """Streaming circular variance anchored at the first observation.

    State (all scalars, no collections):
      n    count
      a    anchor angle
      P    sum sin(d_i), d_i = theta_i - a          (compensated)
      Q    sum (1 - cos d_i), via 2 sin^2(d/2)     (compensated)
    """

    __slots__ = ("n", "a", "P", "pc", "Q", "qc")

    def __init__(self):
        self.n = 0
        self.a = 0.0
        self.P = 0.0
        self.pc = 0.0
        self.Q = 0.0
        self.qc = 0.0

    def _add_p(self, v):
        t = self.P + v
        if abs(self.P) >= abs(v):
            self.pc += (self.P - t) + v
        else:
            self.pc += (v - t) + self.P
        self.P = t

    def _add_q(self, v):
        t = self.Q + v
        if abs(self.Q) >= abs(v):
            self.qc += (self.Q - t) + v
        else:
            self.qc += (v - t) + self.Q
        self.Q = t

    def add(self, theta):
        if isinstance(theta, tuple):
            theta = theta[1]
        if self.n == 0:
            self.a = float(theta)
        d = float(theta) - self.a
        s = math.sin(d)
        h = math.sin(0.5 * d)
        self._add_p(s)
        self._add_q(2.0 * h * h)
        self.n += 1

    def remove(self, theta):
        if isinstance(theta, tuple):
            theta = theta[1]
        d = float(theta) - self.a
        s = math.sin(d)
        h = math.sin(0.5 * d)
        self._add_p(-s)
        self._add_q(-(2.0 * h * h))
        self.n -= 1

    def apply(self, changes):
        for i, old, new in changes:
            self.remove(old)
            self.add(new)

    def variance(self):
        if self.n == 0:
            return 0.0
        p = self.P + self.pc
        q = self.Q + self.qc
        # 1 - R = (Q + 1 - cos(a-meanDir)) / n ; identity:
        # 1 - cos(psi), with sin psi = p/n, cos psi = 1 - q/n:
        # num = Q + (1 - sqrt(1 - (P/n)^2)) * n   -> stable form
        pn = p / self.n
        x = pn * pn
        # 1 - sqrt(1-x) stable: x / (1 + sqrt(1-x))
        anchor_term = x / (1.0 + math.sqrt(max(0.0, 1.0 - x))) if x < 1.0 else 1.0
        num = q + self.n * anchor_term
        if num < 0.0:
            num = 0.0
        return num / self.n


def dec_sin_cos(x):
    """Decimal sin/cos via Taylor series."""
    from decimal import Decimal as D, getcontext
    prec = getcontext().prec
    # sin x: sum (-1)^k x^(2k+1)/(2k+1)!
    x2 = x * x
    term = x
    s = x
    k = 1
    while True:
        term *= -x2 / D((2 * k) * (2 * k + 1))
        s += term
        k += 1
        if abs(term) < D(10) ** (-prec + 5):
            break
    # cos x
    term = D(1)
    c = D(1)
    k = 1
    while True:
        term *= -x2 / D((2 * k - 1) * (2 * k))
        c += term
        k += 1
        if abs(term) < D(10) ** (-prec + 5):
            break
    return s, c


def decimal_reference(xs):
    """High precision Decimal reference of 1 - |mean unit vector|."""
    from decimal import Decimal as D, getcontext
    getcontext().prec = 80
    sx = D(0)
    sy = D(0)
    for t in xs:
        if isinstance(t, tuple):
            t = t[1]
        s, c = dec_sin_cos(D(float(t)))
        sx += c
        sy += s
    n = D(len(xs))
    r = (sx * sx + sy * sy).sqrt() / n
    return float(D(1) - r)


expected = {
    (0, 0, 13): 0.9848348858909637,
    (1, 0, 13): 1.5709793847169736e-06,
    (0, 1, 13): 3.9274498440351817e-07,
    (1, 1, 13): 3.7455084846328986e-13,
    (1, 1, 61): 3.577779220754624e-13,
    (1, 1, 97): 3.8396477183322914e-13,
}

print("=== basic groups ===")
for (a, b, seed), exp in expected.items():
    xs = fixture.observations(a, b, seed)
    est = StreamingCV()
    for t in xs:
        est.add(t)
    got = est.variance()
    ref = decimal_reference(xs)
    rel = abs(got - exp) / exp
    naive = naive_circular_variance(xs)
    print(f"({a},{b},{seed}) n={len(xs)}")
    print(f"  expected = {exp:.17g}")
    print(f"  got      = {got:.17g}  rel={rel:.3e}")
    print(f"  decimal  = {ref:.17g}  rel(dec)={abs(ref-exp)/exp:.3e}")
    print(f"  naive    = {naive:.17g}  rel(naive)={abs(naive-exp)/exp:.3e}")

print()
print("=== revision stream, seed 13, a=b=1 ===")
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
work = list(xs)
est = StreamingCV()
for t in xs:
    est.add(t)
vals = [est.variance()]
for changes in fixture.revisions(xs, 13):
    est.apply(changes)
    for i, old, new in changes:
        work[i] = new
    vals.append(est.variance())

for k, (got, exp) in enumerate(zip(vals, rev_expected)):
    rel = abs(got - exp) / exp
    ref = decimal_reference(work)
    print(f"rev{k}: got={got:.17g} exp={exp:.17g} rel={rel:.3e}  decimal_rel={abs(ref-exp)/exp:.3e}")
