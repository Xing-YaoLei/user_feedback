import torch
import math
import random

torch.set_num_threads(1)


def make(a, b, seed):
    g = torch.Generator().manual_seed(seed)
    m = 87 + seed % 9 if a else 5
    n = 681 + seed % 19 if b else 19
    r = torch.randn(m, n, generator=g, dtype=torch.float64)
    c = torch.arange(n)[None, :]
    z = torch.arange(m)[:, None]
    return (r, c, z)


def reference(data):
    r, c, z = data
    valid = (c % 13 != z % 13) & (c % 5 != z % 5)
    distance = (r * 4).round().abs().masked_fill(~valid, torch.inf)
    best = distance.min(1).values[:, None]
    rank = c * 37 % r.shape[1]
    key = (
        (rank * (r.shape[1] + 1) + c).expand_as(r).masked_fill(distance != best, 2**50)
    )
    return torch.stack([key.argmin(1).double(), best.flatten()], 1)


def long_row(seed=103):
    g = torch.Generator().manual_seed(seed)
    return (
        torch.randn(3, 16511, generator=g, dtype=torch.float64),
        torch.arange(16511)[None, :],
        torch.tensor([[7], [12], [17]]),
    )


if __name__ == "__main__":
    print(reference(make(False, False, 13)).tolist())
