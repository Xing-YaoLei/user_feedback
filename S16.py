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
    n = 12 if not tier else 45
    margin = 40 if not tier else 1200
    rows = [(int(rng.integers(margin // 3, margin)), margin, margin + 19) for _ in range(n)]

    def exact_one(k, r, c):
        N = 5 * margin + 301
        low = max(0, r + c - N)
        high = min(r, c)
        target = math.comb(c, k) * math.comb(N - c, r - k)
        terms = [math.comb(c, j) * math.comb(N - c, r - j) for j in range(low, high + 1)]
        return sum((v for v in terms if v <= target)) / math.comb(N, r)

    def ref():
        return [exact_one(k, r, c) for k, r, c in rows]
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
