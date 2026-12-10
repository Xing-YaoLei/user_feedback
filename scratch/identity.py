"""Verify the rotation identity numerically before coding it."""
import math
import sys
import os

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import fixture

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
    # exact-ish global sums via fsum
    Cg = math.fsum(math.cos(t) for t in xs)
    Sg = math.fsum(math.sin(t) for t in xs)
    R_ref = math.hypot(Cg, Sg) / n
    V_ref = 1.0 - R_ref

    # anchored frame
    ang = xs[0]
    ca, sa = math.cos(ang), math.sin(ang)
    P = math.fsum(math.sin(t - ang) for t in xs)   # sum sin d
    Qm = math.fsum(1.0 - math.cos(t - ang) for t in xs)  # sum (1-cos d), POSITIVE
    # identity checks
    P_from_global = ca * Sg - sa * Cg
    Qm_from_global = n - (ca * Cg + sa * Sg)
    # V = (Qm + n*(1 - sqrt(1-(P/n)^2))) / n
    pn = P / n
    x = pn * pn
    if x < 1.0:
        g = x / (1.0 + math.sqrt(1.0 - x))   # 1-sqrt(1-x) stable
    else:
        g = 1.0
    V_id = (Qm + n * g) / n
    # alternative: directly R from anchored P, Qm: R = sqrt((1-Qm/n)^2 + (P/n)^2)
    R_anch = math.sqrt(max(0.0, (1.0 - Qm / n) ** 2 + pn * pn))
    V_direct = 1.0 - R_anch
    print(f"({a},{b},{seed}) exp={exp:.6g}")
    print(f"  V_ref(global fsum) = {V_ref:.17g}  rel={abs(V_ref-exp)/exp:.2e}")
    print(f"  identity V_id      = {V_id:.17g}  rel={abs(V_id-exp)/exp:.2e}")
    print(f"  1-R anchored direct= {V_direct:.17g}  rel={abs(V_direct-exp)/exp:.2e}")
    print(f"  P identity err     = {abs(P-P_from_global):.3e}")
    print(f"  Q identity err     = {abs(Qm-Qm_from_global):.3e}")
