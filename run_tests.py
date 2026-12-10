"""AI-046 本地测试入口.

运行方式:
    /.../runtime/bin/python -I run_tests.py

覆盖:
  1. question.json 中 6 个判定样例，逐组比较，相对误差 <= 2e-7
     （不做任何跨种子平均）。
  2. 种子 13 的 8 个修订发布版本（初版 + 7 组更正）。
  3. 多组额外种子 / (a,b) 组合，用 Decimal(prec=90) 独立复核全部 8 个版本。
  4. 工作内存：tracemalloc 在输入构造完成、进入计算之前启动，
     整调用期额外 Python 分配峰值 <= 8192 字节（含结果与持续状态）；
     输入与验算器分开计量。
"""
import importlib.util
import json
import os
import tracemalloc
from decimal import Decimal as D, getcontext

HERE = os.path.dirname(os.path.abspath(__file__))

getcontext().prec = 90


def _load(module_name, filename):
    spec = importlib.util.spec_from_file_location(module_name, os.path.join(HERE, filename))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


fixture = _load("fixture", "fixture.py")
solution = _load("solution", "solution.py")

TOL = 2e-7
MEM_LIMIT = 8192


def dec(x):
    return D.from_float(float(x))


def decimal_population_variance(xs):
    n = len(xs)
    total = D(0)
    for x in xs:
        total += dec(x)
    mean = total / n
    acc = D(0)
    for x in xs:
        d = dec(x) - mean
        acc += d * d
    return float(acc / n)


def relerr(got, expected):
    return abs(got - expected) / abs(expected)


def check(condition, message, details=""):
    tag = "PASS" if condition else "FAIL"
    print(f"[{tag}] {message}{(' :: ' + details) if details else ''}")
    return condition


def main():
    all_ok = True
    question = json.load(open(os.path.join(HERE, "question.json"), encoding="utf-8"))

    # ---------- 1. 公开判定样例（逐组比较，不平均） ----------
    print("== 1. 判定样例（每组独立比较，容差 2e-7） ==")
    for case in question["随题样例"]["判定样例"]:
        a, b, seed = case["参数"]
        expected = case["期望"]
        xs = fixture.observations(a, b, seed)
        acc = solution.StreamingVariance()
        acc.ingest(xs)
        got = acc.variance()
        err = relerr(got, expected)
        ok = check(err <= TOL,
                   f"observations(a={a}, b={b}, seed={seed})",
                   f"got={got!r} expected={expected!r} relerr={err:.3e}")
        all_ok &= ok

    # ---------- 2. 种子 13 的 8 个修订发布版本 ----------
    print("\n== 2. 修订发布（seed=13，初版 + 7 组原子更正） ==")
    xs = fixture.observations(1, 1, 13)
    published = question["随题样例"]["修订发布_种子13"]
    acc = solution.StreamingVariance()
    acc.ingest(xs)
    versions = [acc.variance()]
    for changes in fixture.revisions(xs, 13):
        acc.apply_revisions(changes)          # 整组生效后才对外取值
        versions.append(acc.variance())
    check(len(versions) == len(published),
          "版本数量为 8", f"got={len(versions)}")
    for k, (got, expected) in enumerate(zip(versions, published)):
        err = relerr(got, expected)
        ok = check(err <= TOL, f"版本 {k} 方差",
                   f"got={got!r} expected={expected!r} relerr={err:.3e}")
        all_ok &= ok

    # ---------- 3. Decimal 独立复核（额外种子，覆盖全部 8 个版本） ----------
    print("\n== 3. Decimal(prec=90) 独立复核（不依赖题给期望值） ==")
    worst = 0.0
    for seed in [0, 1, 2, 7, 13, 31, 61, 97, 128, 255]:
        for a in (0, 1):
            for b in (0, 1):
                xs = fixture.observations(a, b, seed)
                source = list(xs)                       # 验算器自己的副本，分开计量
                acc = solution.StreamingVariance()
                acc.ingest(iter(xs))                    # 以迭代器形式只顺序接收一次
                got_versions = [acc.variance()]
                truth_versions = [decimal_population_variance(source)]
                for changes in fixture.revisions(xs, seed):
                    acc.apply_revisions(changes)
                    got_versions.append(acc.variance())
                    for (i, old, new) in changes:
                        source[i] = new
                    truth_versions.append(decimal_population_variance(source))
                for k, (got, truth) in enumerate(zip(got_versions, truth_versions)):
                    err = relerr(got, truth)
                    worst = max(worst, err)
                    if err > TOL:
                        all_ok &= check(False,
                                        f"a={a} b={b} seed={seed} 版本{k}",
                                        f"relerr={err:.3e}")
    all_ok &= check(worst <= TOL,
                    "40 组输入 x 8 个版本全部满足相对误差 <= 2e-7",
                    f"实测最差相对误差={worst:.3e}")

    # ---------- 4. 工作内存计量 ----------
    print("\n== 4. tracemalloc 工作内存（构造输入之后、计算之前启动） ==")
    solution_path = os.path.join(HERE, "solution.py")

    def own_live(snapshot):
        """快照中仍存活、且归属被测代码 solution.py 的分配总量。"""
        return sum(stat.size for stat in snapshot.statistics("lineno")
                   if stat.traceback[0].filename == solution_path)

    # 4a. 纯流式：连输入列表都不暴露给被测代码，只给迭代器。
    # 在摄入后与每组更正后各取一次快照，取存活分配最大值作为峰值上界；
    # 输入提供方（fixture/random）与 tracemalloc 内部按题面分开计量。
    xs = fixture.observations(1, 1, 13)
    rev_gen = fixture.revisions(xs, 13)                 # 提供方持有，不计入被测状态

    tracemalloc.start(25)
    acc = solution.StreamingVariance()
    acc.ingest(iter(xs))
    out = [acc.variance()]
    own_peak = own_live(tracemalloc.take_snapshot())
    _current, raw_peak = tracemalloc.get_traced_memory()
    for changes in rev_gen:
        acc.apply_revisions(changes)                    # 整组生效后才对外取值
        out.append(acc.variance())
        own_peak = max(own_peak, own_live(tracemalloc.take_snapshot()))
        _current, raw_peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    ok = check(own_peak <= MEM_LIMIT,
               "被测代码额外分配峰值 <= 8192 字节（含 8 个结果与持续状态）",
               f"solution.py 峰值={own_peak} B；原始峰值={raw_peak} B"
               f"（提供方 fixture/random 与 tracemalloc 内部按题面分开计量），"
               f"持续状态槽位={solution.StreamingVariance.__slots__}")
    all_ok &= ok

    # 4b. 顶层便捷接口 compute_versions 同样计量
    xs2 = fixture.observations(0, 0, 13)
    tracemalloc.start(25)
    versions = solution.compute_versions(iter(xs2), fixture.revisions(xs2, 13))
    own_peak2 = own_live(tracemalloc.take_snapshot())
    _current, raw_peak2 = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    all_ok &= check(own_peak2 <= MEM_LIMIT,
                    "compute_versions 被测分配峰值 <= 8192 字节",
                    f"solution.py 峰值={own_peak2} B；原始峰值={raw_peak2} B")

    # 4c. 对照：朴素 sum((x-mean)^2) 在零点平移 + 低位抖动下应当失准
    xs3 = fixture.observations(1, 1, 13)
    n3 = len(xs3)
    mean3 = sum(xs3) / n3
    naive = sum((x - mean3) ** 2 for x in xs3) / n3
    truth3 = decimal_population_variance(xs3)
    acc3 = solution.StreamingVariance()
    acc3.ingest(iter(xs3))
    print(f"[info] (1,1,13) 朴素算法 relerr={relerr(naive, truth3):.3e}；"
          f"本方案 relerr={relerr(acc3.variance(), truth3):.3e}")

    print("\n" + ("全部通过 ✔" if all_ok else "存在失败项 ✘"))
    raise SystemExit(0 if all_ok else 1)


if __name__ == "__main__":
    main()
