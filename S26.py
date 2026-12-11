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
    n = 35 if not tier else 2100
    x = rng.integers(-50, 51, n)
    w = rng.integers(0, 80, n, dtype=np.int64)
    fractions = np.array([0.007, 0.094, 0.125, 0.35, 0.68, 0.9, 0.98]) if not tier else np.linspace(0.001, 0.999, 2048)

    def ref():
        order = np.argsort(-x)
        a = x[order]
        b = w[order]
        total = b.sum()
        result = []
        for f in fractions:
            budget = f * total
            balance = budget
            s = 0.0
            for score, m in zip(a, b):
                used = min(balance, m)
                s += score * used
                balance -= used
                if balance <= 0:
                    break
            result.append(s / budget)
        return result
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
