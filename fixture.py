import math, random, decimal, statistics, itertools
from decimal import Decimal as D

decimal.getcontext().prec = 90


def dec(x):
    return D.from_float(float(x))


def count(seed):
    return 769 + seed % 19


def observations(a, b, seed):
    g = random.Random(seed)
    n = 799 if a else 33
    rows = []
    for i in range(n):
        u = g.random()
        pair = (u, 1 - u) if b else (u, g.random())
        rows.extend([(i, 0, pair[0]), (i, 1, pair[1])])
    g.shuffle(rows)
    return rows


if __name__ == "__main__":
    rows = observations(1, 1, 13)
    print(len(rows), rows[:3])
