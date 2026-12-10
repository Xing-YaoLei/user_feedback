"""Per-element error diagnosis against Decimal truth."""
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
a = xs[0]

# Decimal per-element reference
d_dec = [D(float(t)) - D(float(a)) for t in xs]
max_sin_abs = 0.0
max_q_abs = 0.0
sum_sin_err = 0.0
sum_q_err = 0.0
sum_sin_err_sq = 0.0
for k, dd in enumerate(d_dec):
    d_float = float(dd)
    s_dec = float(dd.sin()) if hasattr(dd, "sin") else None
    # Decimal has no .sin; use our Taylor decimal function
    s_dec, c_dec = dec_sin_cos(dd)
    q_dec = D(1) - c_dec
    # float computations
    sf = math.sin(d_float)
    qf = 2.0 * math.sin(d_float / 2.0) ** 2
    es = sf - float(s_dec)
    eq = qf - float(q_dec)
    sum_sin_err += es
    sum_q_err += eq
    sum_sin_err_sq += es * es
    max_sin_abs = max(max_sin_abs, abs(es))
    max_q_abs = max(max_q_abs, abs(eq))

n = len(xs)
P_true = float(sum((dd.sin() if hasattr(dd, "sin") else dec_sin_cos(dd)[0]) for dd in d_dec))
Q_true = float(sum(D(1) - dec_sin_cos(dd)[1] for dd in d_dec))
P_float = math.fsum(math.sin(float(dd)) for dd in d_dec)
Q_float = math.fsum(2.0 * math.sin(float(dd) / 2.0) ** 2 for dd in d_dec)
print(f"n={n}")
print(f"max |sin err| = {max_sin_abs:.3e}, sum sin err = {sum_sin_err:.3e}")
print(f"max |q err|   = {max_q_abs:.3e}, sum q err   = {sum_q_err:.3e}")
print(f"P true  = {P_true:.17g}")
print(f"P float = {P_float:.17g}  diff={P_float-P_true:.3e}  rel={abs(P_float-P_true)/abs(P_true):.3e}")
print(f"Q true  = {Q_true:.17g}")
print(f"Q float = {Q_float:.17g}  diff={Q_float-Q_true:.3e}  rel={abs(Q_float-Q_true)/Q_true:.3e}")

# Variance contributions
pn_t, qn_t = P_true / n, Q_true / n
pn_f, qn_f = P_float / n, Q_float / n
R2t = (1 - qn_t) ** 2 + pn_t ** 2
R2f = (1 - qn_f) ** 2 + pn_f ** 2
Vt = (1 - R2t) / (1 + math.sqrt(R2t))
Vf = (1 - R2f) / (1 + math.sqrt(R2f))
print(f"V true  = {Vt:.17g}")
print(f"V float = {Vf:.17g}  rel={abs(Vf-Vt)/Vt:.3e}")

# How big is d range?
print("d min/max:", float(min(d_dec)), float(max(d_dec)))
# Taylor truncation of 5th order
dmax = float(max(abs(dd) for dd in d_dec))
print("d^7/5040 at dmax =", dmax ** 7 / 5040)
print("eps*d =", 2.22e-16 * dmax)
