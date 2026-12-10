"""Wide parameter sweep vs Decimal truth and full revision streams."""
import math
import sys
import os

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fixture
from circular_variance import CircularVariance
from explore2 import dec_sin_cos
from decimal import Decimal as D, getcontext

getcontext().prec = 70


def dec_v(rows):
    sx = sy = D(0)
    m = 0
    for t in rows:
        if isinstance(t, tuple):
            t = t[1]
        s, c = dec_sin_cos(D(float(t)))
        sx += c
        sy += s
        m += 1
    if m == 0:
        return 0.0
    n = D(m)
    R = (sx * sx + sy * sy).sqrt() / n
    return float(D(1) - R)


worst_basic = 0.0
count = 0
for a in (0, 1):
    for b in (0, 1):
        for seed in range(0, 40):
            xs = fixture.observations(a, b, seed)
            est = CircularVariance()
            est.update(xs)
            got = est.variance()
            truth = dec_v(xs)
            rel = abs(got - truth) / truth if truth else abs(got - truth)
            worst_basic = max(worst_basic, rel)
            count += 1
            if rel > 1e-10:
                print(f"NOTE basic ({a},{b},{seed}) rel={rel:.3e}")
print(f"basic sweep: {count} groups, worst rel vs Decimal = {worst_basic:.3e}")

# Full revision streams on a handful of seeds (smaller set: Decimal is slow)
worst_rev = 0.0
for seed in (13, 21, 37):
    for a, b in ((1, 1), (1, 0), (0, 1)):
        xs = fixture.observations(a, b, seed)
        work = list(xs)
        est = CircularVariance()
        est.update(xs)
        publications = [est.variance()]
        for group in fixture.revisions(xs, seed):
            gl = list(group)
            est.revise(gl)
            for i, old, new in gl:
                work[i] = new
            publications.append(est.variance())
        # Decimal check only at the final state to limit runtime
        truth_final = dec_v(work)
        rel = abs(publications[-1] - truth_final) / truth_final
        worst_rev = max(worst_rev, rel)
        # internal consistency: each publication non-negative, count stable
        assert all(v >= 0.0 for v in publications)
        assert est.n == len(xs)
print(f"revision sweep: worst final-state rel vs Decimal = {worst_rev:.3e}")

# Independent RNG-driven stress: concentrated phases at random centers
import random
rng = random.Random(424242)
worst_stress = 0.0
for trial in range(30):
    center = rng.uniform(-20.0, 20.0)
    scale = 10 ** rng.uniform(-9.0, -2.0)
    m = rng.randrange(50, 900)
    xs = [center + scale * rng.randrange(-25, 26) for _ in range(m)]
    est = CircularVariance()
    est.update(xs)
    got = est.variance()
    truth = dec_v(xs)
    if truth == 0.0:
        rel = abs(got - truth)
    else:
        rel = abs(got - truth) / truth
    worst_stress = max(worst_stress, rel)
print(f"random-center stress: 30 trials, worst rel vs Decimal = {worst_stress:.3e}")
