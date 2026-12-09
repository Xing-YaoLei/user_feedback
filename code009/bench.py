#!/opt/homebrew/bin/python3
"""CODE-009 同机性能标定（资源口径：输入已抵达，三次调用取中位；生成/读盘/打印不计）。

直接从随包 sample/ 生成 seed=29 的两档负载并在进程内计时：

* 基础负载：sample/samples.py 9 load —— 120000 行基础复核，预算 300 ms 中位；
* 扩展负载：sample/rounds.py 9 load —— k=80 双版本材料，样本对 + 全部命名
  结论 + focus 见证一同物化为可读 JSON，预算 230 ms 中位。

用法：
    /opt/homebrew/bin/python3 code009/bench.py [--runs N] [--json]
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import statistics
import sys
import time
from pathlib import Path

sys.dont_write_bytecode = True  # 不向随题 sample/ 写 __pycache__

_ROOT = Path(__file__).resolve().parent.parent
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

from code009.core import analyze  # noqa: E402

SAMPLE_DIR = _ROOT / "sample"


def _load_generator(module_name: str, filename: str):
    spec = importlib.util.spec_from_file_location(
        module_name, SAMPLE_DIR / filename)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)  # type: ignore[union-attr]
    return mod


def make_inputs():
    samples = _load_generator("code009_sample_gen", "samples.py")
    rounds = _load_generator("code009_rounds_gen", "rounds.py")
    base_rows = samples.sample(9, "load", 29)
    ext = rounds.make(9, "load", 29)
    return base_rows, ext


def time_calls(payload, runs: int, also_dumps: bool = True):
    """返回每次 (analyze_ms, dump_ms) 与结果；analyze 为纯函数，每次全新状态。"""
    analyze_times = []
    dump_times = []
    result = None
    for _ in range(runs):
        t0 = time.perf_counter()
        result = analyze(payload)
        t1 = time.perf_counter()
        if also_dumps:
            _text = json.dumps(result, ensure_ascii=False, separators=(",", ":"))
            t2 = time.perf_counter()
            dump_times.append((t2 - t1) * 1000.0)
        analyze_times.append((t1 - t0) * 1000.0)
    return analyze_times, dump_times, result


def median3(xs):
    return statistics.median(xs[:3])


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--runs", type=int, default=3,
                     help="计时调用次数（默认 3，按材料口径取前三次中位）")
    ap.add_argument("--json", action="store_true", help="只输出 JSON 读数")
    args = ap.parse_args(argv)

    base_rows, ext = make_inputs()

    base_a, base_d, base_res = time_calls(base_rows, args.runs)
    ext_a, ext_d, ext_res = time_calls(ext, args.runs)

    base_med = median3(base_a)
    ext_med = median3(ext_a)
    ext_total_med = median3([a + d for a, d in zip(ext_a, ext_d)])
    base_total_med = median3([a + d for a, d in zip(base_a, base_d)])

    readings = {
        "python": sys.version.replace("\n", " "),
        "platform": sys.platform,
        "base_load": {
            "rows": base_res["sample_count"],
            "budget_ms_median3": 300.0,
            "analyze_ms_each": [round(x, 3) for x in base_a],
            "json_dump_ms_each": [round(x, 3) for x in base_d],
            "median3_analyze_ms": round(base_med, 3),
            "median3_analyze_plus_dump_ms": round(base_total_med, 3),
            "split_count": base_res["split_pairs"]["count"],
            "merge_count": base_res["merged_pairs"]["count"],
            "split_lex_min_pair": base_res["split_pairs"]["lex_min_pair"],
            "merge_lex_min_pair": base_res["merged_pairs"]["lex_min_pair"],
            "interchangeable": base_res["interchangeable"],
            "within_budget": base_med <= 300.0,
        },
        "ext_load": {
            "k": ext_res["k"],
            "rows": ext_res["sample_count"],
            "observed_cells": len(ext_res["conclusions"]),
            "budget_ms_median3": 230.0,
            "analyze_ms_each": [round(x, 3) for x in ext_a],
            "json_dump_ms_each": [round(x, 3) for x in ext_d],
            "median3_analyze_ms": round(ext_med, 3),
            "median3_analyze_plus_dump_ms": round(ext_total_med, 3),
            "kept_optimum": ext_res["naming"]["kept"],
            "focus": ext_res["focus"],
            "focus_status": ext_res["focus_conclusion"]["status"],
            "has_witnesses": ext_res["focus_witnesses"] is not None,
            "status_counts": ext_res["status_counts"],
            "output_json_bytes": len(json.dumps(ext_res, ensure_ascii=False)),
            "within_budget": ext_med <= 230.0 and ext_total_med <= 230.0,
        },
    }

    if args.json:
        print(json.dumps(readings, ensure_ascii=False, indent=2))
        return 0

    print("=" * 72)
    print("CODE-009 同机耗时标定（perf_counter，单位 ms；输入已在内存）")
    print(f"Python {readings['python']} on {readings['platform']}")
    print("-" * 72)
    b = readings["base_load"]
    print(f"[基础负载 samples.py 9 load]  rows={b['rows']}  预算 <= 300 ms")
    print(f"  analyze 每次: {b['analyze_ms_each']}")
    print(f"  JSON 物化每次: {b['json_dump_ms_each']}")
    print(f"  三次中位 analyze = {b['median3_analyze_ms']} ms"
          f"（analyze+dump = {b['median3_analyze_plus_dump_ms']} ms）"
          f"  -> {'达标' if b['within_budget'] else '超预算'}")
    print(f"  拆开对={b['split_count']} 最小对={b['split_lex_min_pair']}；"
          f"新并对={b['merge_count']} 最小对={b['merge_lex_min_pair']}；"
          f"可互换={b['interchangeable']}")
    print("-" * 72)
    e = readings["ext_load"]
    print(f"[扩展负载 rounds.py 9 load]  k={e['k']} rows={e['rows']} "
          f"观测组合={e['observed_cells']}  预算 <= 230 ms")
    print(f"  analyze 每次: {e['analyze_ms_each']}")
    print(f"  JSON 物化每次: {e['json_dump_ms_each']}")
    print(f"  三次中位 analyze = {e['median3_analyze_ms']} ms"
          f"（analyze+dump = {e['median3_analyze_plus_dump_ms']} ms）"
          f"  -> {'达标' if e['within_budget'] else '超预算'}")
    print(f"  最优保留={e['kept_optimum']}；focus={e['focus']} "
          f"状态={e['focus_status']}；见证已附={e['has_witnesses']}；"
          f"结论计数={e['status_counts']}")
    print(f"  完整结果 JSON 体积={e['output_json_bytes']} 字节")
    print("=" * 72)
    return 0 if (b["within_budget"] and e["within_budget"]) else 1


if __name__ == "__main__":
    raise SystemExit(main())
