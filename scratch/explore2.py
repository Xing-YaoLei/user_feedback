"""Exploration v2: global-frame compensated cos/sin + anchor rotation identity."""
import math
import sys
import os

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import fixture


def _kahan_add(total, comp, v):
    """Kahan compensated add; returns (new_total, new_comp)."""
    t = total + v
    if abs(total) >= abs(v):
        comp += (total - t) + v
    else:
        comp += (v - t) + total
    return t, comp


class StreamingCV:
    """Streaming circular variance, O(1) scalar state.

    State:
      n       count
      ca, sa  cos/sin of anchor angle (first observation)
      C       sum (cos theta_i - ca)   compensated
      S       sum (sin theta_i - sa)   compensated
    Derived (rotation by -anchor):
      P =  ca*S - sa*C     (sum sin d_i)
      Q =  ca*C + sa*S     (sum (cos d_i - 1), negative)
    1-R via stable identity:
      V = -Q/n + (1 - sqrt(1 - (P/n)^2))
    """

    __slots__ = ("n", "ca", "sa", "C", "cc", "S", "sc")

    def __init__(self):
        self.n = 0
        self.ca = 1.0
        self.sa = 0.0
        self.C = 0.0
        self.cc = 0.0
        self.S = 0.0
        self.sc = 0.0

    def _update(self, theta, sign):
        if isinstance(theta, tuple):
            theta = theta[1]
        theta = float(theta)
        if self.n == 0 and sign > 0:
            self.ca = math.cos(theta)
            self.sa = math.sin(theta)
        c = math.cos(theta) - self.ca
        s = math.sin(theta) - self.sa
        if sign > 0:
            self.C, self.cc = _kahan_add(self.C, self.cc, c)
            self.S, self.sc = _kahan_add(self.S, self.sc, s)
            self.n += 1
        else:
            self.C, self.cc = _kahan_add(self.C, self.cc, -c)
            self.S, self.sc = _kahan_add(self.S, self.sc, -s)
            self.n -= 1

    def add(self, theta):
        self._update(theta, 1)

    def remove(self, theta):
        self._update(theta, -1)

    def apply(self, changes):
        for _i, old, new in changes:
            self.remove(old)
            self.add(new)

    def variance(self):
        if self.n == 0:
            return 0.0
        C = self.C + self.cc
        S = self.S + self.sc
        P = self.ca * S - self.sa * C
        Q = self.ca * C + self.sa * S          # negative
        pn = P / self.n
        x = pn * pn
        if x >= 1.0:
            anchor_term = 1.0
        else:
            root = math.sqrt(1.0 - x)
            # 1 - sqrt(1-x) = x / (1 + sqrt(1-x)); the identity below
            # uses the *twice* factor: V = -Q/n + (1 - sqrt(1 - (P/n)^2))
            anchor_term = x / (1.0 + root)
        v = -Q / self.n + anchor_term
        return v if v > 0.0 else 0.0


def dec_sin_cos(x):
    from decimal import Decimal as D, getcontext
    prec = getcontext().prec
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


def naive_circular_variance(xs):
    sx = sy = 0.0
    for t in xs:
        if isinstance(t, tuple):
            t = t[1]
        sx += math.cos(t)
        sy += math.sin(t)
    return 1.0 - math.hypot(sx, sy) / len(xs)


expected = {
    (0, 0, 13): 0.9848348858909637,
    (1, 0, 13): 1.5709793847169736e-06,
    (0, 1, 13): 3.9274498440351817e-07,
    (1, 1, 13): 3.7455084846328986e-13,
    (1, 1, 61): 3.577779220754624e-13,
    (1, 1, 97): 3.8396477183322914e-13,
}

print("=== basic groups ===")
worst = 0.0
for (a, b, seed), exp in expected.items():
    xs = fixture.observations(a, b, seed)
    est = StreamingCV()
    for t in xs:
        est.add(t)
    got = est.variance()
    ref = decimal_reference(xs)
    rel = abs(got - exp) / exp
    worst = max(worst, rel)
    naive = naive_circular_variance(xs)
    print(f"({a},{b},{seed}) n={len(xs)}")
    print(f"  expected = {exp:.17g}")
    print(f"  got      = {got:.17g}  rel={rel:.3e}")
    print(f"  decimal  = {ref:.17g}  rel(dec)={abs(ref-exp)/exp:.3e}")
    print(f"  naive    = {naive:.17g}  rel(naive)={abs(naive-exp)/exp:.3e}")
print("worst rel vs expected:", worst)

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

worst = 0.0
for k, (got, exp) in enumerate(zip(vals, rev_expected)):
    rel = abs(got - exp) / exp
    worst = max(worst, rel)
    ref = decimal_reference(work)
    print(f"rev{k}: got={got:.17g} exp={exp:.17g} rel={rel:.3e}  decimal_rel={abs(ref-exp)/exp:.3e}")
print("worst rev rel vs expected:", worst)
