import math, random, decimal, statistics, itertools
from decimal import Decimal as D

decimal.getcontext().prec = 90


def dec(x):
    return D.from_float(float(x))


def count(seed):
    return 769 + seed % 19


def observations(a, b, seed):
    g = random.Random(seed)
    m = 2800 if a else 36
    p0 = 0.39 if b else 0.986
    return [(p0 + g.random() * 0.005, p0 + g.random() * 0.005) for _ in range(m)]


def revisions(xs, seed):
    source = list(xs)
    rng = random.Random(seed + 107)
    for order in range(7):
        picks = rng.sample(range(len(source)), min(19, len(source)))
        changes = []
        for j, i in enumerate(picks):
            old = source[i]
            new = source[(i + 3 * order + 17) % len(source)]
            if isinstance(old, tuple) and isinstance(old[0], int):
                new = (old[0], new[1])
            changes.append((i, old, new))
            source[i] = new
        yield changes


if __name__ == "__main__":
    rows = observations(1, 1, 13)
    print(len(rows), rows[:3])
