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
    n = 32 if not tier else 5600
    g = 7 if not tier else 970
    a = rng.integers(0, g, n)
    b = rng.integers(0, g, n)
    w = rng.integers(1, 200, n)
    if tier:
        w[0] = 10 ** 15
        a[0] = 0
        b[0] = 0

    def score(A, B, C, N):
        D = N * (A + B) - 2 * A * B
        return 1.0 if D == 0 else 2 * (N * C - A * B) / D

    def pair(x):
        return x * (x - 1) // 2

    def ref():
        grid = np.zeros((g, g), dtype=object)
        np.add.at(grid, (a, b), w)
        return [score(sum(map(pair, grid.sum(1))), sum(map(pair, grid.sum(0))), sum(map(pair, grid.flat)), pair(grid.sum()))]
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
