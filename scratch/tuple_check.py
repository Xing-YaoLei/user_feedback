"""Check tuple case and streaming-generator memory behavior."""
import math
import random
import sys
import tracemalloc
import os

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from robust_fast import CV, fsum_ref

rng = random.Random(999)
xs = [(i, 2.4 + 1e-9 * rng.randrange(-5, 6)) for i in range(300)]
est = CV()
for t in xs:
    est.add(t)
src = list(xs)
rng2 = random.Random(999)

# correct reference: fsum over the angle component
def fsum_angles(rows):
    vals = [r[1] for r in rows]
    n = len(vals)
    C = math.fsum(math.cos(t) for t in vals)
    S = math.fsum(math.sin(t) for t in vals)
    cn, sn = C / n, S / n
    R2 = cn * cn + sn * sn
    omr = 1.0 - R2
    return omr / (1.0 + math.sqrt(R2)) if omr > 0 else 0.0

print("initial: est =", est.variance(), " fsum =", fsum_angles(src))
for order in range(7):
    picks = rng2.sample(range(len(src)), min(19, len(src)))
    changes = []
    for i in picks:
        old = src[i]
        new = (old[0], src[(i + 3 * order + 17) % len(src)][1])
        changes.append((i, old, new))
        src[i] = new
    est.apply(changes)
    got = est.variance()
    ref = fsum_angles(src)
    denom = max(ref, 1e-18)
    print(f"tuple rev{order}: got={got:.6g} fsum={ref:.6g} absdiff={abs(got-ref):.3e}")

# Streaming a generator directly (no materialized list inside estimator):
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import fixture

def streamed_apply(estimator, gen):
    """Consume revision groups one at a time without holding all batches."""
    for changes in gen:
        estimator.apply(changes)
        yield estimator.variance()

xs = fixture.observations(1, 1, 13)
est = CV()
for t in xs:
    est.add(t)
tracemalloc.start(1)
b0, _ = tracemalloc.get_traced_memory()
gen = fixture.revisions(xs, 13)
results = list(streamed_apply(est, gen))
_, pk = tracemalloc.get_traced_memory()
tracemalloc.stop()
print()
print("streaming generator results:", [f"{v:.6g}" for v in results])
print(f"peak while consuming generator (includes generator's own allocs): {pk-b0} bytes")
