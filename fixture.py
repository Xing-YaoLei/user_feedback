import torch, random, math

torch.set_num_threads(1)


def sizes(a, b, seed):
    return (29 + seed % 5 if a else 3, 47 + seed % 7 if b else 4)


def make(a, b, seed):
    m, n = sizes(a, b, seed)
    rng = random.Random(seed)
    ids = list(range(m))
    rng.shuffle(ids)
    return {"ids": ids, "n": n, "seed": seed}


class Meter:
    def __init__(self):
        self.lanes = 0

    def __call__(self, bank, values):
        t = torch.as_tensor(values, dtype=torch.int64)
        self.lanes += t.numel()
        return ((t * 17 + bank * 31 + 19) % 257).tolist()


def reference(d, engine=None):
    e = engine or Meter()
    out = []
    for i in d["ids"]:
        state = 3
        path = [1, 2, 1] * (d["n"] // 3) + [i % 5, 7]
        for tick in path:
            state = e(tick, [state])[0]
        out.append((i, state))
    return out


def cases(seed):
    rng = random.Random(seed)
    indices = list(range(31))
    rng.shuffle(indices)
    return [
        (
            i,
            [
                (1 if t >= 42 + i % 5 else 0, (1, 2, 1)[t % 3] if t < 49 else i % 5)
                for t in range(53)
            ],
        )
        for i in indices
    ]


def step(revision, bank, s):
    return int(
        (torch.tensor(s, dtype=torch.int64) * 17 + bank * 31 + 19 + revision * 37) % 257
    )


if __name__ == "__main__":
    print(reference(make(False, False, 13)))
