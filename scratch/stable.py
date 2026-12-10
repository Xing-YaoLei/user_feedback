"""Clean test of stable 1-R formulas against Decimal truth."""
import math
import sys
import os

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fixture
from explore2 import dec_sin_cos
from decimal import Decimal as D, getcontext

getcontext().prec = 80


def decimal_v(xs):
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


def stable_global(xs):
    """Global-frame fsum + V = (1-R^2)/(1+R), 1-R^2 = 2 - (C^2+S^2)/n^2."""
    n = len(xs)
    C = math.fsum(math.cos(t) for t in xs)
    S = math.fsum(math.sin(t) for t in xs)
    cn = C / n
    sn = S / n
    one_minus_R2 = 1.0 - (cn * cn + sn * sn)
    if one_minus_R2 <= 0.0:
        return 0.0
    R = math.hypot(cn, sn)
    return one_minus_R2 / (1.0 + R)


def stable_ref(xs, ref):
    """Rotate to frame with x-axis at `ref`; small angles d=t-ref.
    State: P = sum sin d, Q = sum (1-cos d) via 2 sin^2(d/2).
    R^2 = (1-Q/n)^2 + (P/n)^2; V=(1-R^2)/(1+R), stable.
    """
    n = len(xs)
    P = math.fsum(math.sin(t - ref) for t in xs)
    Q = math.fsum(2.0 * math.sin((t - ref) / 2.0) ** 2 for t in xs)
    pn = P / n
    qn = Q / n
    R2 = (1.0 - qn) ** 2 + pn * pn
    one_minus_R2 = 1.0 - R2
    if one_minus_R2 <= 0.0:
        return 0.0
    R = math.sqrt(R2)
    return one_minus_R2 / (1.0 + R)


def stable_ref_direct_R(xs, ref):
    """Same state, but compute R then V=1-R directly (for comparison)."""
    n = len(xs)
    P = math.fsum(math.sin(t - ref) for t in xs)
    Q = math.fsum(2.0 * math.sin((t - ref) / 2.0) ** 2 for t in xs)
    pn = P / n
    qn = Q / n
    R = math.hypot(1.0 - qn, pn)
    return 1.0 - R


cases = [
    (0, 0, 13, 0.9848348858909637),
    (1, 0, 13, 1.5709793847169736e-06),
    (0, 1, 13, 3.9274498440351817e-07),
    (1, 1, 13, 3.7455084846328986e-13),
    (1, 1, 61, 3.577779220754624e-13),
    (1, 1, 97, 3.8396477183322914e-13),
]
for a, b, seed, exp in cases:
    xs = fixture.observations(a, b, seed)
    truth = decimal_v(xs)
    vg = stable_global(xs)
    vr = stable_ref(xs, 2.4)
    vr0 = stable_ref(xs, xs[0])
    vd = stable_ref_direct_R(xs, 2.4)
    print(f"({a},{b},{seed}) exp={exp:.6g}")
    print(f"  decimal truth        {truth:.17g}")
    print(f"  global stable        {vg:.17g} rel={abs(vg-exp)/exp:.2e}")
    print(f"  ref=2.4 stable       {vr:.17g} rel={abs(vr-exp)/exp:.2e}")
    print(f"  ref=xs[0] stable     {vr0:.17g} rel={abs(vr0-exp)/exp:.2e}")
    print(f"  ref=2.4 direct 1-R   {vd:.17g} rel={abs(vd-exp)/exp:.2e}")
