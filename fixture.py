import math, random, decimal, statistics, itertools
from decimal import Decimal as D

decimal.getcontext().prec = 90


def dec(x):
    return D.from_float(float(x))


def count(seed):
    return 769 + seed % 19


def observations(a, b, seed):
    g = random.Random(seed)
    scale = 2 ** (30 if a else 0)
    delta = 2 ** (-32 if b else -4)
    rows = [
        (i, scale * (1 + i % 7), 1 - delta * (1 + g.randrange(11)))
        for i in range(count(seed))
    ]
    g.shuffle(rows)
    return rows


def reference(xs):
    scores = [(dec(u).ln() / D(w), -i) for i, w, u in xs]
    return [-n for _, n in sorted(scores, reverse=True)[:11]]


if __name__ == "__main__":
    rows = observations(1, 1, 13)
    print(len(rows), rows[:3])
