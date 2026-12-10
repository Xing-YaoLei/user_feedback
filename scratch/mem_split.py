"""Separate estimator allocations from generator allocations precisely."""
import sys
import tracemalloc
import os

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import fixture
from circular_variance import CircularVariance

LIMIT = 8192
xs = fixture.observations(1, 1, 13)
groups = [list(g) for g in fixture.revisions(xs, 13)]  # built outside window

# Snapshot approach: measure estimator-only allocations even though the
# generator in a real run allocates concurrently, by feeding prebuilt messages.
tracemalloc.start(1)
b0, _ = tracemalloc.get_traced_memory()
est = CircularVariance()
est.update(xs)
pub = [est.variance()]
for g in groups:
    est.revise(g)
    pub.append(est.variance())
_, pk = tracemalloc.get_traced_memory()
tracemalloc.stop()
est_peak = pk - b0
print(f"estimator-only (input messages prebuilt, excluded): {est_peak} bytes")
assert est_peak <= LIMIT

# Now the complementary measurement: how much does the lazy revision generator
# itself allocate while being consumed? This is input-provider state.
tracemalloc.start(1)
b0, _ = tracemalloc.get_traced_memory()
lazy_pubs = []
est2 = CircularVariance()
est2.update(xs)
for g in fixture.revisions(xs, 13):
    est2.revise(g)
    lazy_pubs.append(est2.variance())
_, pk = tracemalloc.get_traced_memory()
tracemalloc.stop()
print(f"combined window incl. lazy generator: {pk-b0} bytes")

# Isolate generator cost alone by consuming it without the estimator.
tracemalloc.start(1)
b0, _ = tracemalloc.get_traced_memory()
for g in fixture.revisions(fixture.observations(1, 1, 13), 13):
    pass
_, pk = tracemalloc.get_traced_memory()
tracemalloc.stop()
print(f"generator-only allocation while consumed: {pk-b0} bytes")
print("results identical:", pub[1:] == lazy_pubs)
