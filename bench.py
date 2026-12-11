"""按题面口径计时：输入已驻留内存，计时包含准备与结果组装，取重复中位数。"""
import json
import statistics
import sys
from time import perf_counter_ns

import numpy as np

sys.path.insert(0, ".")
import S10
from solution import leave_one_out_medians


def bench(fn, repeats=25, warmup=3):
    for _ in range(warmup):
        fn()
    samples = []
    for _ in range(repeats):
        t0 = perf_counter_ns()
        out = fn()
        samples.append((perf_counter_ns() - t0) / 1e6)
    return statistics.median(samples), min(samples), out


def main():
    report = {}
    for tier, n in ((0, 31), (1, 3600)):
        d, ref_fn = S10.fixture(np.random.default_rng(17), tier)
        x = d["x"]
        cand = lambda: leave_one_out_medians(x)
        ref_med, ref_min, ref_out = bench(ref_fn)
        cand_med, cand_min, cand_out = bench(cand)
        exact = np.array_equal(np.asarray(cand_out, dtype=np.float64),
                               np.asarray(ref_out, dtype=np.float64))
        ratio = cand_med / ref_med
        report[f"tier{tier}_n{n}"] = {
            "reference_median_ms": round(ref_med, 5),
            "candidate_median_ms": round(cand_med, 5),
            "reference_min_ms": round(ref_min, 5),
            "candidate_min_ms": round(cand_min, 5),
            "speedup": round(ref_med / cand_med, 2),
            "candidate_over_reference_ratio": round(ratio, 6),
            "budget_ratio": round(1 / 15, 6),
            "within_budget_1_15": ratio <= 1 / 15,
            "bitwise_exact": bool(exact),
        }
    print(json.dumps(report, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
