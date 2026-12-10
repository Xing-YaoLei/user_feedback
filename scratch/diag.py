"""Diagnose where the ~2e-4 error at smallest scale comes from."""
import math
import sys
import os

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fixture
from explore2 import decimal_reference, dec_sin_cos
from decimal import Decimal as D, getcontext

xs = fixture.observations(1, 1, 13)
n = len(xs)

# Decimal-accurate per-phase components
getcontext().prec = 80
d_sx = D(0)
d_sy = D(0)
for t in xs:
    s, c = dec_sin_cos(D(float(t)))
    d_sx += c
    d_sy += s
dn = D(n)
d_R = (d_sx * d_sx + d_sy * d_sy).sqrt() / dn
d_V = D(1) - d_R
print("decimal V =", float(d_V))

# Float per-phase errors
Cg = math.fsum(math.cos(t) for t in xs)
Sg = math.fsum(math.sin(t) for t in xs)
f_R = math.hypot(Cg, Sg) / n
f_V = 1.0 - f_R
print("fsum V   =", f_V, " rel=", abs(f_V - float(d_V)) / float(d_V))

# Compare sums at component level
print("Cg float =", Cg)
print("Cg dec   =", float(d_sx))
print("Sg float =", Sg)
print("Sg dec   =", float(d_sy))
print("err Cg   =", Cg - float(d_sx))
print("err Sg   =", Sg - float(d_sy))

# What does V depend on? V=1-R; dV ~ -(Cg dCg + Sg dSg)/(n^2 R)
dC = Cg - float(d_sx)
dS = Sg - float(d_sy)
dV_est = -(Cg * dC + Sg * dS) / (n * n * f_R)
print("estimated dV from component errors =", dV_est)
print("actual dV =", f_V - float(d_V))

# scale of a single cos/sin rounding error
t0 = xs[0]
s0, c0 = dec_sin_cos(D(float(t0)))
print("single cos err ~", math.cos(t0) - float(c0))
print("single sin err ~", math.sin(t0) - float(s0))

# Try: compute cos/sin of centered values around 2.4 using identity,
# i.e. work relative to a FIXED reference 2.4
ref = 2.4
cr, sr = math.cos(ref), math.sin(ref)
# cos(t) = cos(ref + d) = cr cos d - sr sin d
P2 = math.fsum(math.sin(t - ref) for t in xs)   # sum sin d
Qm2 = math.fsum(1.0 - math.cos(t - ref) for t in xs)
# R^2 = (1 - Qm2/n)^2 + (P2/n)^2  (in ref frame)
pn = P2 / n
qm = Qm2 / n
R2 = math.sqrt(max(0.0, (1.0 - qm) ** 2 + pn * pn))
V2 = 1.0 - R2
print("relative-to-2.4 V (small d, direct 1-cos) =", V2, " rel=", abs(V2 - float(d_V)) / float(d_V))

# stable 1-cos for the small d
Qm3 = math.fsum(2.0 * math.sin((t - ref) / 2.0) ** 2 for t in xs)
qm3 = Qm3 / n
R3 = math.sqrt(max(0.0, (1.0 - qm3) ** 2 + pn * pn))
V3 = 1.0 - R3
print("relative-to-2.4 V (stable 2sin^2)         =", V3, " rel=", abs(V3 - float(d_V)) / float(d_V))

# Also the stable identity V = qm + (1-sqrt(1-(pn)^2))? derive:
# R = sqrt((1-qm)^2+pn^2); V=1-R.
x = pn * pn
g = x / (1.0 + math.sqrt(max(0.0, 1.0 - x)))
V4 = qm3 + g
print("identity V = qm + g                       =", V4, " rel=", abs(V4 - float(d_V)) / float(d_V))
