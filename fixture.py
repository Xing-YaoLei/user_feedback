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
    keep = ((c + z) % 5 != 0) & (z % 17 != 0)
    w = (1 + c % 4).double() * keep
    probs = (r * 7 + (z % 3 - 1) * 15).sigmoid()
    total = w.sum(1)
    pos = total > 0
    safe = total.clamp_min(1)
    mean = (w * probs).sum(1) / safe
    spread = (w * (probs - mean[:, None]).square()).sum(1) / safe
    return torch.stack([mean, spread, pos.double()], 1)


def long_row(seed=103):
    g = torch.Generator().manual_seed(seed)
    return (
        torch.randn(3, 16511, generator=g, dtype=torch.float64),
        torch.arange(16511)[None, :],
        torch.tensor([[7], [12], [17]]),
    )


if __name__ == "__main__":
    print(reference(make(False, False, 13)).tolist())
