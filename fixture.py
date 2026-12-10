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
    rooms = {}
    out = []
    n = d["n"]
    m = len(d["ids"])
    for i in d["ids"]:
        for j in range(n):
            choice = (i + j // 5) % 4
            room = rooms.get(choice, 0)
            expert = choice if room < m * n // 8 else 4
            rooms[choice] = room + 1
            key = i % 7 * 100 + j % 13
            v = [e(h, [key])[0] for h in range(5)]
            out.append((i, j, expert, v[expert]))
    return out


if __name__ == "__main__":
    print(reference(make(False, False, 13)))
