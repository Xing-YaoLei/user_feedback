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
    n = 38 if not tier else 147000
    t = rng.integers(0, 70 if not tier else 540, n)
    y = rng.integers(0, 2, n)
    w = rng.integers(0, 20, n)
    if tier:
        w[::93] *= 10 ** 7
        t[::12] = 2

    def collate(is_fast):
        success = np.zeros(t.max() + 1)
        mass = success.copy()
        for x, a, b in zip(t, y, w):
            mass[x] += b
            success[x] += a * b
        return (success, mass)

    def pool(good, exact):
        s, m = collate(good)
        stack = []
        for i in range(len(s)):
            if m[i] == 0:
                continue
            stack.append([i, i, s[i], m[i]])
            while len(stack) > 1 and stack[-2][2] * stack[-1][3] > stack[-1][2] * stack[-2][3]:
                lo = stack.pop()
                hi = stack.pop()
                stack.append([hi[0], lo[1], hi[2] + lo[2], hi[3] + lo[3]])
        out = np.zeros_like(s)
        for i, j, a, b in stack:
            out[i:j + 1] = a / b
        return out[m > 0]

    def ref():
        return pool(False, True)

    def good():
        return pool(True, True)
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
