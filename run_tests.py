"""本地测试入口（单线程）。

覆盖：
1. tier0（8x11，88 项）逐项结果与 B20.py 参考实现完全一致，并核对题面给的前 12 项预览；
2. tier1（290x85）及多种子、两档规模的逐项一致性；
3. 计时：输入已驻留内存时开始计时，含准备与结果组装，重复取中位数；
   要求本方案中位数耗时不超过同机逐条参考中位数的一半。

用随题解释器运行：
    /.../runtime/bin/python -I run_tests.py
"""

import importlib.util
import json
import statistics
import time
from pathlib import Path

import numpy as np
import torch

torch.set_num_threads(1)

HERE = Path(__file__).resolve().parent


def _load(name, filename):
    spec = importlib.util.spec_from_file_location(name, HERE / filename)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


b20 = _load("b20_baseline", "B20.py")
solution = _load("solution_mod", "solution.py")

PREVIEW = [20.0, 20.0, 20.0, 30.0, 21.0, 36.0, 36.0, 27.0, 14.0, 16.0, 20.0, 22.0]
TIMING_REPEATS = 21
SPEED_GOAL = 0.5  # 不超过参考耗时的一半


def timed(fn, repeats):
    readings = []
    result = None
    for _ in range(repeats):
        start = time.perf_counter_ns()
        result = fn()
        readings.append((time.perf_counter_ns() - start) / 1e6)
    return result, statistics.median(readings)


def main():
    failures = []

    # ---------- 1. tier0 逐项核对 + 题面预览 ----------
    data0, ref0 = b20.fixture(17, 0)
    expected0 = ref0()
    got0 = solution.solve(data0["lo"], data0["hi"], data0["limits"], data0["starts"])
    if not torch.equal(got0, expected0):
        failures.append("tier0(seed17): 与参考实现逐项不一致")
    if got0.shape != (8, 11):
        failures.append(f"tier0 形状错误: {tuple(got0.shape)} != (8, 11)")
    if got0.numel() != 88:
        failures.append(f"tier0 结果项数错误: {got0.numel()} != 88")
    preview = [float(v) for v in got0.ravel()[:12].tolist()]
    if preview != PREVIEW:
        failures.append(f"tier0 前12项预览不匹配: {preview}")

    # ---------- 2. 多种子、两档规模逐项一致性 ----------
    for seed in (1, 2, 3, 17, 42, 99, 12345):
        for tier in (0, 1):
            data, ref = b20.fixture(seed, tier)
            expected = ref()
            got = solution.solve(data["lo"], data["hi"], data["limits"], data["starts"])
            if got.shape != expected.shape or not torch.equal(got, expected):
                failures.append(f"seed={seed} tier={tier}: 逐项不一致 "
                                f"(shape {tuple(got.shape)} vs {tuple(expected.shape)})")

    # ---------- 3. tier1 计时（输入驻留内存，含准备与组装，中位数） ----------
    data1, ref1 = b20.fixture(17, 1)
    lo, hi, lim, starts = data1["lo"], data1["hi"], data1["limits"], data1["starts"]

    # 计时前先各跑一次预热，避免首次调用的一次性开销进入读数
    ref1()
    solution.solve(lo, hi, lim, starts)

    ref_result, ref_ms = timed(ref1, TIMING_REPEATS)
    got1, sol_ms = timed(lambda: solution.solve(lo, hi, lim, starts), TIMING_REPEATS)
    ratio = sol_ms / ref_ms

    if not torch.equal(got1, ref_result):
        failures.append("tier1 计时用例结果与参考不一致")
    if ratio > SPEED_GOAL:
        failures.append(f"未达到一半耗时目标: 方案 {sol_ms:.4f}ms / 参考 {ref_ms:.4f}ms "
                        f"= {ratio:.3f} > {SPEED_GOAL}")

    report = {
        "环境": "Python 单线程 (torch.set_num_threads(1))",
        "tier0": {"shape": list(got0.shape), "项数": got0.numel(),
                  "前12项": preview, "题面预览匹配": preview == PREVIEW},
        "tier1": {"shape": list(got1.shape), "项数": got1.numel()},
        "计时": {"重复次数": TIMING_REPEATS, "参考中位数_ms": round(ref_ms, 4),
                "方案中位数_ms": round(sol_ms, 4), "耗时比": round(ratio, 4),
                "加速倍数": round(ref_ms / sol_ms, 2),
                "满足不超过一半": ratio <= SPEED_GOAL},
        "结果": "全部通过" if not failures else "失败",
        "失败项": failures,
    }
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
