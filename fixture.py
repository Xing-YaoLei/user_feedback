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
    fine = (r * 4).log_softmax(1)
    same = c % 7 == z % 7
    course = torch.logsumexp(fine.masked_fill(~same, -torch.inf), 1)
    target = ((z * 11 + 2) % r.shape[1]).long()
    return torch.stack(
        [-(0.8 * fine.gather(1, target).flatten() + 0.2 * course), course.exp()], 1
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
