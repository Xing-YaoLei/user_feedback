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
    n, m = (11, 7) if not tier else (850, 140)
    A = torch.randint(0, 15, (n, m), generator=g)
    A[:, 0] = 1
    ids = torch.randperm(m, generator=g)
    targets = torch.randint(1, 121, (n, 1), generator=g)

    def ref():
        out = []
        for row, k in zip(A.tolist(), targets.flatten().tolist()):
            d = sum(row)
            floors = [x * k // d for x in row]
            r = k - sum(floors)
            idx = sorted(range(m), key=lambda j: (-(row[j] * k % d), int(ids[j])))
            for c in idx[:r]:
                floors[c] += 1
            out.append(floors)
        return torch.tensor(out)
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
