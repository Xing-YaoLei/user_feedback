"""Trace where float pipeline diverges from Decimal, step by step."""
import math
import sys
import os

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fixture
from explore2 import dec_sin_cos
from decimal import Decimal as D, getcontext

getcontext().prec = 80
xs = fixture.observations(1, 1, 13)
n = len(xs)

# Decimal exact pipeline (global frame)
sx = sy = D(0)
for t in xs:
    s, c = dec_sin_cos(D(float(t)))
    sx += c
    sy += s
dn = D(n)
cn_d, sn_d = sx / dn, sy / dn
R2_d = cn_d * cn_d + sn_d * sn_d
R_d = R2_d.sqrt()
V_d = D(1) - R_d
V_stable_d = (D(1) - R2_d) / (D(1) + R_d)
print("Decimal:")
print("  cn =", float(cn_d))
print("  sn =", float(sn_d))
print("  R2 =", float(R2_d))
print("  1-R2 =", float(D(1) - R2_d))
print("  R =", float(R_d))
print("  V (1-R)      =", float(V_d))
print("  V stable dec =", float(V_stable_d))

# Float pipeline
C = math.fsum(math.cos(t) for t in xs)
S = math.fsum(math.sin(t) for t in xs)
cn = C / n
sn = S / n
R2 = cn * cn + sn * sn
omr2 = 1.0 - R2
R = math.sqrt(R2)
Vf = omr2 / (1.0 + R)
print()
print("Float:")
print("  cn =", cn, " diff from dec =", cn - float(cn_d))
print("  sn =", sn, " diff from dec =", sn - float(sn_d))
print("  R2 =", R2, " diff =", R2 - float(R2_d))
print("  1-R2 =", omr2, " dec 1-R2 =", float(D(1) - R2_d))
print("  R =", R)
print("  V stable float =", Vf)
print()
print("expected =", 3.7455084846328986e-13)
print("V rel err =", abs(Vf - 3.7455084846328986e-13) / 3.7455084846328986e-13)

# key: represent 1-R2 in decimal precision, and see what float rounding does
omr2_d = D(1) - R2_d
print()
print("decimal 1-R2 =", omr2_d)
print("float   1-R2 =", D(repr(omr2)))
print("rel rounding of 1-R2 in float =", abs(D(repr(omr2)) - omr2_d) / omr2_d)

# Also check: is fsum C,S exactly the decimal sums?
print()
print("C float vs dec diff =", C - float(sx))
print("S float vs dec diff =", S - float(sy))
