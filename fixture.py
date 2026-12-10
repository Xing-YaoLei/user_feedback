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
        for j in range(d["n"]):
            q = e(0, [i % 7, i % 7 + 1])[0]
            doc = e(1, [j % 11, j % 11 + 1])[1]
            out.append((i, j, q * doc))
    return out


if __name__ == "__main__":
    print(reference(make(False, False, 13)))
