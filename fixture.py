import math, random, decimal, statistics, itertools
from decimal import Decimal as D

decimal.getcontext().prec = 90


def dec(x):
    return D.from_float(float(x))


def count(seed):
    return 769 + seed % 19


def observations(a, b, seed):
    g = random.Random(seed)
    n = 1103 if a else 41
    scale = 2 if b else 29
    return [(i % 2, g.randrange(-scale, scale + 1)) for i in range(n)]


if __name__ == "__main__":
    rows = observations(1, 1, 13)
    print(len(rows), rows[:3])
