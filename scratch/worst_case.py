"""Identify the worst random-center stress case and its error scale."""
import math
import random
import sys
import os

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from circular_variance import CircularVariance
from explore2 import dec_sin_cos
from decimal import Decimal as D, getcontext

getcontext().prec = 70
rng = random.Random(424242)
worst = (0.0, None)
for trial in range(30):
    center = rng.uniform(-20.0, 20.0)
    scale = 10 ** rng.uniform(-9.0, -2.0)
    m = rng.randrange(50, 900)
    xs = [center + scale * rng.randrange(-25, 26) for _ in range(m)]
    est = CircularVariance()
    est.update(xs)
    got = est.variance()
    sx = sy = D(0)
    for t in xs:
        s, c = dec_sin_cos(D(float(t)))
        sx += c
        sy += s
    dn = D(m)
    truth = float(D(1) - (sx * sx + sy * sy).sqrt() / dn)
    rel = abs(got - truth) / truth if truth else abs(got - truth)
    dmax = max(abs(t - xs[0]) for t in xs)
    if rel > worst[0]:
        worst = (rel, (trial, center, scale, m, got, truth, dmax))
rel, info = worst
trial, center, scale, m, got, truth, dmax = info
print(f"worst trial={trial} center={center:.4f} scale={scale:.3e} m={m}")
print(f"max |d| vs anchor = {dmax:.4f} (Taylor branch threshold 0.125)")
print(f"got={got:.17g} truth={truth:.17g}")
print(f"abs error = {abs(got-truth):.3e}, rel = {rel:.3e}, tolerance 1e-7")
