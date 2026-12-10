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
    p = (r.mul(1.5).round() + z % 3 * 200).softmax(1)
    v, k = torch.sort(p, descending=True, stable=True)
    cut = (v.cumsum(1) < 0.83).sum(1).clamp(max=r.shape[1] - 1)
    return torch.stack(
        [
            k.gather(1, cut[:, None]).flatten().double(),
            v.cumsum(1).gather(1, cut[:, None]).flatten(),
        ],
        1,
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
