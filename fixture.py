import torch, random

torch.set_num_threads(1)


def make(a, b, seed):
    m = 28 + seed % 5 if a else 3
    n = 78 + seed % 7 if b else 5
    rng = random.Random(seed)
    return [build(m, n, rng, rank) for rank in (0, 1)]


def build(m, n, g, rank):
    return [
        [g.randrange(9) if (i + j + rank) % 4 else 0 for j in range(n - rank)]
        for i in range(m)
    ]


def reference(ranks):
    return [sorted(a + b)[(len(a + b) - 1) // 2] for a, b in zip(*ranks)]


if __name__ == "__main__":
    print(reference(make(False, False, 13)))
