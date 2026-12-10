"""Broad accuracy + memory sweep for the candidate solution."""
import sys, tracemalloc, gc
from decimal import Decimal as D, getcontext
sys.path.insert(0, "/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runs/pro277/round-1/attempt-1/workspace")
import fixture
from solution import CovarianceState, run_lifecycle

getcontext().prec = 90


def dec_cov(rows):
    n = len(rows)
    sx = sum((D.from_float(x) for x, _ in rows), D(0))
    sy = sum((D.from_float(y) for _, y in rows), D(0))
    mx, my = sx / n, sy / n
    s = D(0)
    for x, y in rows:
        s += (D.from_float(x) - mx) * (D.from_float(y) - my)
    return float(s / (n - 1))


def ref_versions(a, b, seed):
    rows = fixture.observations(a, b, seed)
    versions = [dec_cov(rows)]
    cur = list(rows)
    for group in fixture.revisions(rows, seed):
        for i, old, new in group:
            cur[i] = new
        versions.append(dec_cov(cur))
    return versions


worst = {"rel": 0.0, "where": None}
count_versions = 0


def check_series(a, b, seed):
    global worst, count_versions
    rows = fixture.observations(a, b, seed)
    groups = list(fixture.revisions(rows, seed))
    got = run_lifecycle(rows, groups)
    exp = ref_versions(a, b, seed)  # rebuilds internally; second generation is deterministic
    # NOTE: ref_versions regenerates rows; instead recompute expectation from same rows:
    return got, exp


def ref_versions_from(rows, seed):
    versions = [dec_cov(rows)]
    cur = list(rows)
    for group in fixture.revisions(rows, seed):
        for i, old, new in group:
            cur[i] = new
        versions.append(dec_cov(cur))
    return versions


# Deterministic sweep over many seeds, all combos for initial + (1,1) revision series.
seeds = list(range(0, 80)) + [101, 137, 200, 255, 256, 999, 12345, 20261211 % 100000]
for seed in seeds:
    for a in (0, 1):
        for b in (0, 1):
            rows = fixture.observations(a, b, seed)
            init_got = CovarianceState().ingest(rows).covariance()
            init_exp = dec_cov(rows)
            r = abs(init_got - init_exp) / abs(init_exp) if init_exp != 0 else abs(init_got)
            count_versions += 1
            if r > worst["rel"]:
                worst = {"rel": r, "where": f"init a={a} b={b} seed={seed} got={init_got!r} exp={init_exp!r}"}
            # Full revision replay for every combo (8 versions).
            groups = list(fixture.revisions(rows, seed))
            got = run_lifecycle(rows, groups)
            exp = ref_versions_from(rows, seed)
            for k, (g, e) in enumerate(zip(got, exp)):
                r = abs(g - e) / abs(e) if e != 0 else abs(g)
                count_versions += 1
                if r > worst["rel"]:
                    worst = {"rel": r, "where": f"rev v{k} a={a} b={b} seed={seed} got={g!r} exp={e!r}"}

print(f"compared {count_versions} versions across {len(seeds)} seeds x 4 combos x 8")
print(f"WORST rel err = {worst['rel']:.3e} at {worst['where']}")

# Public exact checks
PUB_REV13 = [2.7930125243338113e-07, 2.801887462334247e-07, 2.813736023031997e-07,
             2.799320134908554e-07, 2.802403489657159e-07, 2.8145007316073336e-07,
             2.801519411640813e-07, 2.770428338462407e-07]
rows13 = fixture.observations(1, 1, 13)
groups13 = list(fixture.revisions(rows13, 13))
got13 = run_lifecycle(rows13, groups13)
print("seed13 revision exact-match flags vs published:", [g == e for g, e in zip(got13, PUB_REV13)])
print("max rel vs published:", max(abs(g-e)/abs(e) for g, e in zip(got13, PUB_REV13)))

# Memory measurement: exact contract boundary.
rows_m = fixture.observations(1, 1, 13)
groups_m = list(fixture.revisions(rows_m, 13))
# warm imports done; force gc
gc.collect()
tracemalloc.start(25)
res = run_lifecycle(rows_m, groups_m)
cur, peak = tracemalloc.get_traced_memory()
tracemalloc.stop()
print(f"lifecycle tracemalloc current={cur} peak={peak} bytes (budget 8192); results={len(res)}")

# Per-step peak: fresh tracing around each covariance call on a persisted state.
state = CovarianceState().ingest(rows_m)
tracemalloc.start(25)
_ = state.covariance()
c0, p0 = tracemalloc.get_traced_memory(); tracemalloc.stop()
print(f"single covariance() call peak={p0}")
tracemalloc.start(25)
state.apply_group(groups_m[0])
_ = state.covariance()
c1, p1 = tracemalloc.get_traced_memory(); tracemalloc.stop()
print(f"apply_group+covariance peak={p1}")

# State structural footprint
st = CovarianceState().ingest(rows_m)
print("state getsizeof:", sys.getsizeof(st), "slots:", CovarianceState.__slots__)
slot_bytes = sum(sys.getsizeof(getattr(st, s)) for s in CovarianceState.__slots__)
print("sum slot object sizes:", slot_bytes, "total approx:", sys.getsizeof(st) + slot_bytes)
refs = gc.get_referents(st)
print("gc referents of state:", refs)

# Meter teeth: naive keeper under tracemalloc
def naive_keeper(rows, groups):
    cur_rows = list(rows)
    outs = []
    def cov(data):
        n = len(data)
        mx = sum(x for x, _ in data) / n
        my = sum(y for _, y in data) / n
        return sum((x-mx)*(y-my) for x, y in data) / (n-1)
    outs.append(cov(cur_rows))
    for g in groups:
        for i, old, new in g:
            cur_rows[i] = new
        outs.append(cov(cur_rows))
    return outs

tracemalloc.start(25)
_ = naive_keeper(rows_m, groups_m)
_, naive_peak = tracemalloc.get_traced_memory()
tracemalloc.stop()
print(f"naive full-history keeper peak={naive_peak} bytes (must exceed 8192)")
