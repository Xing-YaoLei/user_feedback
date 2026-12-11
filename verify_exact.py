"""与随题基线 np.median(np.delete(x, i)) 逐位比对，覆盖多种规模与分布。"""
import sys
import numpy as np

sys.path.insert(0, ".")
import S10
from solution import leave_one_out_medians


def ref(x):
    return np.array([np.median(np.delete(x, i)) for i in range(len(x))])


def exact_equal(a, b):
    if a.shape != b.shape:
        return False
    return all(x == y or (np.isnan(x) and np.isnan(y)) for x, y in zip(a, b))


def main():
    rng = np.random.default_rng(20261212)
    failures = []

    # 1) 题面 fixture：tier 0/1/2 × 多种子
    for tier in (0, 1, 2):
        for seed in (17, 1, 2, 3, 7, 42, 99, 2026):
            d, r = S10.fixture(np.random.default_rng(seed), tier)
            x = d["x"]
            got = leave_one_out_medians(x)
            want = np.asarray(r(), dtype=np.float64)
            if not exact_equal(got, want):
                failures.append(("fixture", tier, seed))

    # 2) 不同 n（奇偶全覆盖）、不同取值跨度与偏移
    for n in list(range(0, 12)) + [13, 15, 16, 31, 32, 33, 100, 101, 255, 256, 1000, 3599, 3600]:
        for span, off in ((5, 0), (1, 0), (21, 2 ** 50), (3, -(2 ** 50)), (50, 0), (7, 10 ** 9)):
            x = rng.integers(-span, span + 1, n) + off if n else np.array([], dtype=np.int64)
            got = leave_one_out_medians(x)
            if n >= 2:
                want = ref(x)
                if not exact_equal(got, want):
                    failures.append(("random", n, span, off))
            elif n == 1 and not (np.isnan(got[0])):
                failures.append(("random-n1", n))

    # 3) 边界构造
    edge = [
        [5],
        [5, 5],
        [5, 5, 5, 5],
        [1, 2],
        [1, 1, 2, 2],
        [1, 1, 1, 2, 2],
        [-3, -3, -3, -3, 100],
        [2 ** 50, 2 ** 50 + 1, 2 ** 50 + 1, 2 ** 50 + 2],
        [-(2 ** 52), -(2 ** 52) + 1, -(2 ** 52) + 1],
        list(range(10)),
        list(range(11)),
        [0] * 100 + [1] * 100,
        [7] * 1799 + [8] * 1801,
        [7] * 1800 + [8] * 1800,
    ]
    for x in edge:
        xa = np.array(x, dtype=np.int64)
        got = leave_one_out_medians(xa)
        want = ref(xa)
        if not exact_equal(got, want):
            failures.append(("edge", x[:8]))

    # 4) list 输入 / float 整数值输入
    x = rng.integers(-9, 12, 3600) + (2 ** 50)
    got_list = leave_one_out_medians(x.tolist())
    got_float = leave_one_out_medians(x.astype(np.float64))
    want = ref(x)
    if not exact_equal(got_list, want) or not exact_equal(got_float, want):
        failures.append(("dtype", "list/float"))

    # 5) 非整数浮点输入（通用排序路径）
    xf = rng.standard_normal(37)
    got = leave_one_out_medians(xf)
    want = ref(xf)
    if not np.allclose(got, want, rtol=0, atol=0, equal_nan=True):
        failures.append(("float-nonint",))

    if failures:
        print("FAILURES:", failures[:10])
        sys.exit(1)
    print("ALL EXACT CHECKS PASSED")


if __name__ == "__main__":
    main()
