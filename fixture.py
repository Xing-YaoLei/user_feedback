import math, random, decimal, statistics, itertools
from decimal import Decimal as D

decimal.getcontext().prec = 90


def dec(x):
    return D.from_float(float(x))


def count(seed):
    return 769 + seed % 19


def observations(a, b, seed):
    g = random.Random(seed)
    return [1 + 3.1 * a + 3.2 * b + g.random() * 0.2 for _ in range(count(seed))]


if __name__ == "__main__":
    rows = observations(1, 1, 13)
    print(len(rows), rows[:3])
