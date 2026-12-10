"""Exploratory numerical probe for AI-047 (not part of deliverable)."""
import sys, math
from decimal import Decimal as D, getcontext
sys.path.insert(0, "/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runs/pro277/round-1/attempt-1/workspace")
import fixture

getcontext().prec = 90

PUB_SAMPLES = [
    (0, 0, 13, 74.97435905832577),
    (1, 0, 13, 74.97435905832577),
    (0, 1, 13, 2.7930125243338113e-07),
    (1, 1, 13, 2.7930125243338113e-07),
    (1, 1, 61, 2.655460981584084e-07),
    (1, 1, 97, 2.74248759666673e-07),
]
PUB_REV13 = [
    2.7930125243338113e-07,
    2.801887462334247e-07,
    2.813736023031997e-07,
    2.799320134908554e-07,
    2.802403489657159e-07,
    2.8145007316073336e-07,
    2.801519411640813e-07,
    2.770428338462407e-07,
]


def dec_cov(rows):
    """High-precision reference: exact binary64 values -> Decimal, centered."""
    n = len(rows)
    sx = sum((D.from_float(x) for x, _ in rows), D(0))
    sy = sum((D.from_float(y) for _, y in rows), D(0))
    mx = sx / n
    my = sy / n
    s = D(0)
    for x, y in rows:
        dx = D.from_float(x) - mx
        dy = D.from_float(y) - my
        s += dx * dy
    return float(s / (n - 1))


def stat_cov(rows):
    import statistics
    return statistics.covariance([x for x, _ in rows], [y for _, y in rows])


def fsum_center_cov(rows):
    xs = [x for x, _ in rows]
    ys = [y for _, y in rows]
    n = len(rows)
    mx = math.fsum(xs) / n
    my = math.fsum(ys) / n
    return math.fsum((x - mx) * (y - my) for x, y in rows) / (n - 1)


def naive_raw_cov(rows):
    n = len(rows)
    sx = sum(x for x, _ in rows)
    sy = sum(y for _, y in rows)
    sxy = sum(x * y for x, y in rows)
    return (sxy - sx * sy / n) / (n - 1)


def welford_cov(rows):
    n = 0
    mx = my = 0.0
    c = 0.0
    for x, y in rows:
        n += 1
        dx = x - mx
        mx += dx / n
        dy = y - my
        my += dy / n
        c += dx * (y - my)  # classic Welford cross
    return c / (n - 1)


def shifted_cov(rows):
    """Shift by first row's values, then two-pass float means of residuals."""
    x0, y0 = rows[0]
    rx = [x - x0 for x, _ in rows]
    ry = [y - y0 for _, y in rows]
    n = len(rows)
    mx = math.fsum(rx) / n
    my = math.fsum(ry) / n
    return math.fsum((a - mx) * (b - my) for a, b in zip(rx, ry)) / (n - 1)


def replay_revisions(a, b, seed):
    rows = fixture.observations(a, b, seed)
    out = [dec_cov(rows)]
    cur = list(rows)
    for group in fixture.revisions(rows, seed):
        for i, old, new in group:
            cur[i] = new
        out.append(dec_cov(cur))
    return out


def rel(g, e):
    return abs(g - e) / abs(e)


print("=== initial samples: candidate references vs published ===")
for a, b, seed, pub in PUB_SAMPLES:
    rows = fixture.observations(a, b, seed)
    n = len(rows)
    d = dec_cov(rows)
    sc = stat_cov(rows)
    fc = fsum_center_cov(rows)
    nv = naive_raw_cov(rows)
    w = welford_cov(rows)
    sh = shifted_cov(rows)
    print(f"a={a} b={b} seed={seed} n={n}")
    print(f"  pub      {pub!r}")
    print(f"  decimal  {d!r}  rel={rel(d,pub):.3e} exact={d==pub}")
    print(f"  statistics {sc!r} rel={rel(sc,pub):.3e} exact={sc==pub}")
    print(f"  fsumCent {fc!r} rel={rel(fc,pub):.3e} exact={fc==pub}")
    print(f"  welford  {w!r} rel={rel(w,pub):.3e} exact={w==pub}")
    print(f"  shifted  {sh!r} rel={rel(sh,pub):.3e} exact={sh==pub}")
    print(f"  naiveRaw {nv!r} rel={rel(nv,pub):.3e}")

print()
print("=== revision series seed13: decimal replay vs published ===")
for a, b in [(1, 1), (0, 1), (1, 0), (0, 0)]:
    got = replay_revisions(a, b, 13)
    maxrel = max(rel(g, e) for g, e in zip(got, PUB_REV13))
    exact = [g == e for g, e in zip(got, PUB_REV13)]
    print(f"a={a} b={b}: maxRel={maxrel:.3e} exact_flags={exact}")
    if (a, b) == (1, 1):
        for k, (g, e) in enumerate(zip(got, PUB_REV13)):
            print(f"  v{k}: dec={g!r} pub={e!r} rel={rel(g,e):.2e}")
