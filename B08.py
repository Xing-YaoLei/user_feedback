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
    n, t = (7, 10) if not tier else (180, 60)
    a = torch.randint(-8, 9, (n, t), generator=g)
    b = torch.randint(-8, 9, (n, t), generator=g)
    L = torch.randint(t // 2, t + 1, (n,), generator=g)
    R = (L + torch.randint(-4, 5, (n,), generator=g)).clamp(1, t)
    inf = 1000000000

    def ref():
        out = []
        for x, y, l, r in zip(a.tolist(), b.tolist(), L.tolist(), R.tolist()):
            d = [[inf] * (r + 1) for _ in range(l + 1)]
            d[0][0] = 0
            for i in range(1, l + 1):
                for j in range(max(1, i - 4), min(r, i + 4) + 1):
                    d[i][j] = abs(x[i - 1] - y[j - 1]) + min(d[i - 1][j], d[i][j - 1], d[i - 1][j - 1])
            out.append(d[l][r])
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
