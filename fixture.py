import torch, random

torch.set_num_threads(1)


def make(a, b, seed):
    m = 28 + seed % 5 if a else 3
    n = 78 + seed % 7 if b else 5
    rng = random.Random(seed)
    return [build(m, n, rng, rank) for rank in (0, 1)]


def build(m, n, g, rank):
    return [
        [[g.randrange(-1, 5), g.randrange(-1, 5)] for j in range(n - rank)]
        for i in range(m)
    ]


def reference(ranks):
    out = []
    for c in range(5):
        pairs = [p for shard in ranks for seq in shard for p in seq if min(p) >= 0]
        out.append(
            [
                sum((x == c and y == c for x, y in pairs)),
                sum((x == c or y == c for x, y in pairs)),
            ]
        )
    return out


if __name__ == "__main__":
    print(reference(make(False, False, 13)))
