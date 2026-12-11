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
    n, w = (7, 12) if not tier else (430, 110)
    q = torch.randn((n, w, 4), generator=g, dtype=torch.double)
    q[:, ::7] *= -1
    q[:, ::11] *= 0.0
    lengths = torch.randint(w // 2, w + 1, (n,), generator=g)

    def ref():
        out = torch.zeros_like(q)
        for i, x in enumerate(q):
            prev = None
            for j, v in enumerate(x[:lengths[i]]):
                m = torch.linalg.vector_norm(v)
                if m == 0:
                    continue
                v = v / m
                if prev is not None and torch.dot(v, prev) < 0:
                    v = -v
                out[i, j] = v
                prev = v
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
