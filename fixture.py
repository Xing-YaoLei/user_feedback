import torch, random

torch.set_num_threads(1)


def make(a, b, seed):
    m = 28 + seed % 5 if a else 3
    n = 78 + seed % 7 if b else 5
    rng = random.Random(seed)
    return [build(m, n, rng, rank) for rank in (0, 1)]


def build(m, n, g, rank):
    return [
        [
            [(i + j // 3) % 11, g.randrange(-2, 3), rank * 100000 + i * n + j]
            for j in range(n - rank)
        ]
        for i in range(m)
    ]


def reference(ranks):
    accum = {}
    for shard in ranks:
        for seq in shard:
            for row, grad, clock in seq:
                val, t = accum.get(row, (0, -1))
                accum[row] = (val + grad, max(t, clock))
    return [[row, store[0], store[1]] for row, store in sorted(accum.items())]


if __name__ == "__main__":
    print(reference(make(False, False, 13)))
