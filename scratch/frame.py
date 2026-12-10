"""Confirm: reference computes per-element sin/cos at GLOBAL angles."""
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


def global_float_v(xs):
    """Per-element float sin/cos at global angle, fsum, stable V."""
    n = len(xs)
    C = math.fsum(math.cos(t) for t in xs)
    S = math.fsum(math.sin(t) for t in xs)
    cn, sn = C / n, S / n
    R2 = cn * cn + sn * sn
    omr = 1.0 - R2
    if omr <= 0:
        return 0.0
    return omr / (1.0 + math.sqrt(R2))


def anchor_v(xs):
    """Small-angle anchor frame (near-exact trig)."""
    n = len(xs)
    a = xs[0]
    P = math.fsum(math.sin(t - a) for t in xs)
    Q = math.fsum(2.0 * math.sin((t - a) / 2.0) ** 2 for t in xs)
    pn, qn = P / n, Q / n
    R2 = (1 - qn) ** 2 + pn ** 2
    omr = 1.0 - R2
    if omr <= 0:
        return 0.0
    return omr / (1.0 + math.sqrt(R2))


# Quantify per-element global trig errors
xs = fixture.observations(1, 1, 13)
errs_c = []
errs_s = []
for t in xs:
    s, c = dec_sin_cos(D(float(t)))
    errs_c.append(math.cos(t) - float(c))
    errs_s.append(math.sin(t) - float(s))
print("sum cos err =", math.fsum(errs_c), " rms =", math.sqrt(math.fsum(e * e for e in errs_c) / len(errs_c)))
print("sum sin err =", math.fsum(errs_s), " rms =", math.sqrt(math.fsum(e * e for e in errs_s) / len(errs_s)))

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
    vg = global_float_v(xs)
    va = anchor_v(xs)
    vd = dec_v(xs)
    print(f"({a},{b},{seed}) exp={exp:.6g}")
    print(f"   global-float rel={abs(vg-exp)/exp:.3e} | anchor rel={abs(va-exp)/exp:.3e} | decimal rel={abs(vd-exp)/exp:.2e}")
