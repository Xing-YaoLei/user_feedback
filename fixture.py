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
    mask = ((c + z) % 7 != 0) & (z % 11 != 0)
    s = (r * 18 + c % 9).masked_fill(~mask, -torch.inf)
    p = s.softmax(1).nan_to_num()
    return torch.stack(
        [(p * (c % 13 - 6)).sum(1), (p * (c % 5)).sum(1), mask.any(1).double()], 1
    )


def long_row(seed=103):
    g = torch.Generator().manual_seed(seed)
    return (
        torch.randn(3, 16511, generator=g, dtype=torch.float64),
        torch.arange(16511)[None, :],
        torch.tensor([[7], [12], [17]]),
    )


if __name__ == "__main__":
    print(reference(make(False, False, 13)).tolist())
