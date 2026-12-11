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
    n, p = (5, 15) if not tier else (401, 190)
    box = torch.randint(-40, 61, (n, p, 2, 4), generator=g)
    image = torch.randint(2, 41, (n, 2), generator=g)

    def ref():
        out = []
        for (a, b), rows in zip(image.tolist(), box.tolist()):
            result = []
            for A, B in rows:

                def clip(r):
                    return (max(0, r[0]), max(0, r[1]), min(a, r[2]), min(b, r[3]))

                def area(x):
                    return max(0, x[2] - x[0]) * max(0, x[3] - x[1])
                A = clip(A)
                B = clip(B)
                common = area([max(A[0], B[0]), max(A[1], B[1]), min(A[2], B[2]), min(A[3], B[3])])
                result.append([area(A) + area(B) - common, common])
            out.append(result)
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
