import math, random, decimal, statistics, itertools
from decimal import Decimal as D

decimal.getcontext().prec = 90


def dec(x):
    return D.from_float(float(x))


def count(seed):
    return 769 + seed % 19


def observations(a, b, seed):
    g = random.Random(seed)
    base = 2.0 ** (12 if a else 1)
    step = 2.0 ** (-10 if b else 0)
    return [
        (base + i * step, base + (3 * i + g.choice([-1, 0, 1])) * step)
        for i in [g.randrange(-5, 7) for _ in range(count(seed))]
    ]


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
