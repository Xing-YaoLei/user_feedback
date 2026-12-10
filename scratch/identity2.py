"""Test identity using GLOBAL fsum sums; diagnose fsum accuracy."""
import math
import sys
import os

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fixture
from explore2 import decimal_reference

for a, b, seed, exp in [
    (0, 0, 13, 0.9848348858909637),
    (1, 0, 13, 1.5709793847169736e-06),
    (0, 1, 13, 3.9274498440351817e-07),
    (1, 1, 13, 3.7455084846328986e-13),
    (1, 1, 61, 3.577779220754624e-13),
    (1, 1, 97, 3.8396477183322914e-13),
]:
    xs = fixture.observations(a, b, seed)
    n = len(xs)
    Cg = math.fsum(math.cos(t) for t in xs)
    Sg = math.fsum(math.sin(t) for t in xs)
    R_ref = math.hypot(Cg, Sg) / n
    V_1mR = 1.0 - R_ref

    ang = xs[0]
    ca, sa = math.cos(ang), math.sin(ang)
    # identity quantities derived PURELY from global sums
    P = ca * Sg - sa * Cg                       # ~ sum sin d
    Qm = n - (ca * Cg + sa * Sg)                # ~ sum (1-cos d)
    pn = P / n
    x = pn * pn
    g = x / (1.0 + math.sqrt(max(0.0, 1.0 - x))) if x < 1.0 else 1.0
    V_id = (Qm + n * g) / n
    # also: R directly from global components with stable 1-R via hypot
    V_stable = 1.0 - math.hypot(Cg / n, Sg / n)

    dec = decimal_reference(xs)
    print(f"({a},{b},{seed}) exp={exp:.6g} n={n}")
    print(f"  decimal            = {dec:.17g} rel={abs(dec-exp)/exp:.2e}")
    print(f"  1-hypot(fsum)      = {V_stable:.17g} rel={abs(V_stable-exp)/exp:.2e}")
    print(f"  identity(global)   = {V_id:.17g} rel={abs(V_id-exp)/exp:.2e}")
    print(f"  Qm={Qm:.6e}  n*g={n*g:.6e}  x={x:.3e}")
