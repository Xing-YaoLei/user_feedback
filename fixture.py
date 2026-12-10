import math, random, decimal, statistics, itertools
from decimal import Decimal as D

decimal.getcontext().prec = 90


def dec(x):
    return D.from_float(float(x))


def count(seed):
    return 769 + seed % 19


def observations(a, b, seed):
    g = random.Random(seed)
    scale = 2.0 ** (-5 - 10 * a - 9 * b)
    return [
        (0.25 + i % 7 / 32, g.choice([-1, 1]) * scale * (1 + i % 3))
        for i in range(count(seed))
    ]


def reference(xs):

    def single(p, d):
        p = dec(p)
        q = p + dec(d)
        return p * (p / q).ln() + (1 - p) * ((1 - p) / (1 - q)).ln()

    return float(sum((single(p, d) for p, d in xs)) / len(xs))


if __name__ == "__main__":
    rows = observations(1, 1, 13)
    print(len(rows), rows[:3])
