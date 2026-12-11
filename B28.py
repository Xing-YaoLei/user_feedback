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
import torch
import torch.nn.functional as F

torch.set_num_threads(1)

def gen(seed):
    return torch.Generator().manual_seed(seed)


def fixture(seed, tier):
    g = gen(seed)
    n, w = (9, 10) if not tier else (505, 183)
    x = torch.randn(n, w, generator=g, dtype=torch.double) * 3.0
    valid = torch.rand(n, w, generator=g) > 0.48
    valid[:, 0] = True
    total = torch.rand(n, 1, generator=g, dtype=torch.double) * 3.0 + 0.1

    def ref():
        out = torch.zeros_like(x)
        for i in range(n):
            a = x[i, valid[i]]
            ordered = a.sort(descending=True).values
            count = torch.arange(1, len(a) + 1, dtype=torch.double)
            t = (ordered.cumsum(0) - total[i]) / count
            k = (ordered > t).sum()
            out[i, valid[i]] = (a - t[k - 1]).clamp_min(0)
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
    _, reference = fixture(args.seed, args.tier)
    summarize(reference, args.repeats, args.all)
