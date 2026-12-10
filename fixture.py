import torch, random

torch.set_num_threads(1)


def make(a, b, seed):
    m = 28 + seed % 5 if a else 3
    n = 78 + seed % 7 if b else 5
    rng = random.Random(seed)
    return [build(m, n, rng, rank) for rank in (0, 1)]


def build(m, n, g, rank):

    def label(j, i):
        return (j // 13 + i) % 5 if j % 39 < 28 else 0

    return [
        [label(j + (n - 1 + i % 3 * 9 if rank else 0), i) for j in range(n - rank)]
        for i in range(m)
    ]


def reference(ranks):
    from itertools import groupby

    return [[v for v, _ in groupby(a + b) if v] for a, b in zip(*ranks)]


if __name__ == "__main__":
    print(reference(make(False, False, 13)))
