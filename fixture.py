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
    n = d["n"]
    for i in d["ids"]:
        length = n if i % 11 == 0 else 3 + i % 4
        seq = [(j * 11 + i) % 67 for j in range(length)]
        padded = seq + [0] * (max(n, 6) - length)
        coded = e(i % 2, padded)
        stride = 2 + i % 2
        out.append((i, [sum(coded[j : j + 3]) for j in range(0, length - 2, stride)]))
    return out


def fragments(d, seed):
    chunks = []
    rng = random.Random(seed)
    active = {}
    for i in d["ids"]:
        size = d["n"] if i % 11 == 0 else 3 + i % 4
        active[i] = [0, [(j * 11 + i) % 67 for j in range(size)]]
    while active:
        i = rng.choice(list(active))
        pos, seq = active[i]
        stop = min(pos + rng.choice([1, 2, 4, 7]), len(seq))
        chunks.append((i, pos, seq[pos:stop], stop == len(seq)))
        if stop == len(seq):
            del active[i]
        else:
            active[i][0] = stop
    return chunks


def chunk_oracle(d, seed):
    clocks = {}
    emits = []
    for i, pos, chunk, end in fragments(d, seed):
        x = clocks.setdefault(i, [])
        x.extend(chunk)
        step = 2 + i % 2
        out = []
        for j in range(0, len(x) - 2, step):
            if pos < j + 3 <= len(x):
                out.append(
                    sum(((q * 17 + i % 2 * 31 + 19) % 257 for q in x[j : j + 3]))
                )
        emits.append([i, out])
    return emits


if __name__ == "__main__":
    print(reference(make(False, False, 13)))
