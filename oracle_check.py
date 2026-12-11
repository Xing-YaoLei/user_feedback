import random
from itertools import product

NEG = (1 << 64) - 1


def brute(flags):
    n = len(flags)
    out = [NEG] * n
    for i in range(n):
        bits = 0
        for j in range(i, n):
            if flags[j] < 0:
                break
            bits |= flags[j]
            if bits == 7:
                out[i] = j - i + 1
                break
    return out


def fast(flags):
    n = len(flags)
    out = [NEG] * n
    p1 = p2 = p4 = -1
    for i in range(n - 1, -1, -1):
        f = flags[i]
        if f < 0:
            p1 = p2 = p4 = -1
            continue
        if f == 1:
            p1 = i
        elif f == 2:
            p2 = i
        else:
            p4 = i
        if p1 >= 0 and p2 >= 0 and p4 >= 0:
            r = max(p1, p2, p4)
            out[i] = r - i + 1
    return out


def main():
    cases = 0
    for length in range(1, 7):
        for tup in product((-1, 1, 2, 4), repeat=length):
            f = list(tup)
            assert brute(f) == fast(f), f
            cases += 1

    random.seed(12345)
    for _ in range(2000):
        length = random.randint(1, 400)
        f = []
        for _ in range(length):
            x = random.random()
            if x < 0.08:
                f.append(-1)
            else:
                f.append(random.choice((1, 2, 4)))
        assert brute(f) == fast(f)
        cases += 1

    for k in (5, 7, 33, 500):
        for _ in range(20):
            length = random.randint(1, 1500)
            f = []
            for i in range(length):
                if i % k == 0:
                    f.append(-1)
                elif i % k < 4:
                    f.append(4)
                else:
                    f.append(1 << random.randint(0, 2))
            assert brute(f) == fast(f)
            cases += 1

    print("all", cases, "independent oracle cases passed")


if __name__ == "__main__":
    main()
