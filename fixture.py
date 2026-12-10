import math, random, decimal, statistics, itertools
from decimal import Decimal as D

decimal.getcontext().prec = 90


def dec(x):
    return D.from_float(float(x))


def count(seed):
    return 769 + seed % 19


def observations(a, b, seed):
    g = random.Random(seed)
    m = 3005 if a else 79
    return [(0.48 if b else 0.94) + g.random() * 0.025 for _ in range(m)]


if __name__ == "__main__":
    rows = observations(1, 1, 13)
    print(len(rows), rows[:3])
