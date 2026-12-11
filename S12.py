import argparse
import json
import math
import itertools
import warnings
from collections import Counter, defaultdict
from decimal import Decimal, localcontext
from statistics import median
from pathlib import Path
from time import perf_counter_ns

import numpy as np
from scipy import special, stats
import mpmath as mp


def fixture(rng, tier):
    n = 120 if not tier else 100000
    x = rng.integers(-20, 35, n)
    w = rng.integers(0, 17, n, dtype=np.int64)
    if tier:
        w[:] = 0
        w[:96] = 2 ** 49
        x[:48] = -1
        x[48:96] = 1
        w[-1] = 1
        x[-1] = 1
    thresh = [(1, 2), (1, 3), (99, 100), (9, 10), (14, 17)]

    def ref():
        totals = Counter()
        for z, c in zip(x, w):
            totals[int(z)] += int(c)
        total = sum(totals.values())
        out = []
        for u, v in thresh:
            mass = 0
            for z, c in sorted(totals.items()):
                mass += c
                if mass * v >= total * u:
                    out.append(z)
                    break
        return out
    return ({k: v for k, v in locals().items() if not callable(v)}, ref)

def summarize(reference, repeat=1, print_all=False):
    readings = []
    for _ in range(repeat):
        start = perf_counter_ns()
        result = reference()
        readings.append((perf_counter_ns() - start) / 1e6)
    result = np.asarray(result)
    values = result.tolist() if print_all else result.ravel()[:12].tolist()
    print(json.dumps(dict(shape=list(result.shape), values=values, reference_ms=median(readings)),
                     ensure_ascii=False, allow_nan=False))

if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("tier", type=int, choices=(0, 1, 2), nargs="?", default=0)
    p.add_argument("seed", type=int, nargs="?", default=17)
    p.add_argument("--repeats", type=int, default=1)
    p.add_argument("--all", action="store_true")
    args = p.parse_args()
    _, reference = fixture(np.random.default_rng(args.seed), args.tier)
    summarize(reference, args.repeats, args.all)
