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
    n, t = (6, 10) if not tier else (240, 35)
    a = torch.randint(0, 6, (n, t), generator=g)
    b = torch.randint(0, 6, (n, t), generator=g)
    A = torch.randint(0, t + 1, (n,), generator=g)
    B = torch.randint(0, t + 1, (n,), generator=g)
    insert = torch.randint(1, 5, (n,), generator=g)
    drop = torch.randint(1, 5, (n,), generator=g)

    def ref():
        out = []
        for x, y, p, q, c, d in zip(a.tolist(), b.tolist(), A.tolist(), B.tolist(), insert.tolist(), drop.tolist()):
            diag = list(range(q + 1))
            diag = [j * c for j in diag]
            for i in range(1, p + 1):
                row = [i * d]
                for j in range(1, q + 1):
                    row.append(min(row[-1] + c, diag[j] + d, diag[j - 1] + (x[i - 1] != y[j - 1]) * 2))
                diag = row
            out.append(diag[q])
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
