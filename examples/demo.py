#!/opt/homebrew/bin/python3
"""CODE-009 调用示例：直接复用随题 sample/ 生成器，演示两种形态的 API 用法。

运行（在仓库根目录或任意目录均可）：
    /opt/homebrew/bin/python3 examples/demo.py
"""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

sys.dont_write_bytecode = True  # 不向随题 sample/ 写 __pycache__

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from code009.core import analyze, analyze_base, analyze_extended  # noqa: E402

SAMPLE_DIR = ROOT / "sample"


def _gen(module: str, filename: str):
    spec = importlib.util.spec_from_file_location(module, SAMPLE_DIR / filename)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)  # type: ignore[union-attr]
    return mod


def main() -> int:
    samples = _gen("demo_samples", "samples.py")
    rounds = _gen("demo_rounds", "rounds.py")

    print("### 1) 基础复核：samples.py 9 contrast（4 行小样）")
    base_rows = samples.sample(9, "contrast", 29)
    base = analyze_base(base_rows)
    print(json.dumps({
        "split": base["split_pairs"],
        "merged": base["merged_pairs"],
        "interchangeable": base["interchangeable"],
    }, ensure_ascii=False, indent=2))

    print("\n### 2) 扩展命名复核：rounds.py 9 ordinary（k=3，focus=[0,1]）")
    ext = rounds.make(9, "ordinary", 29)
    result = analyze_extended(ext)
    print("最优对照表（旧名 i -> 新名）:", result["naming"]["mapping"],
          " 最多保留样本:", result["naming"]["kept"])
    print("每个实际旧新组合的结论:")
    for c in result["conclusions"]:
        print(f"  old={c['old']} new={c['new']} samples={c['samples']:>2} "
              f"-> {c['status']}")
    print("focus 结论:", result["focus_conclusion"]["status"])
    w = result["focus_witnesses"]
    print("  保留 focus 的见证:", w["retain"]["mapping"],
          f"(kept={w['retain']['kept']})")
    print("  改名 focus 的见证:", w["rename"]["mapping"],
          f"(kept={w['rename']['kept']})")

    print("\n### 3) 统一入口 analyze 自动分派（同一函数吃两种契约）")
    print("base  ->", analyze(base_rows)["mode"])
    print("ext   ->", analyze(ext)["mode"])

    print("\n### 4) 负载规模读数（只打印摘要；完整计时见 code009/bench.py）")
    big_base = samples.sample(9, "load", 29)
    big_ext = rounds.make(9, "load", 29)
    rb = analyze(big_base)
    re_ = analyze(big_ext)
    print(f"base load: {rb['sample_count']} 行, "
          f"拆开 {rb['split_pairs']['count']}（最小对 {rb['split_pairs']['lex_min_pair']}）, "
          f"新并 {rb['merged_pairs']['count']}（最小对 {rb['merged_pairs']['lex_min_pair']}）")
    print(f"ext load : k={re_['k']}, {re_['sample_count']} 行, "
          f"最优保留 {re_['naming']['kept']}, "
          f"结论 {re_['status_counts']}, focus={re_['focus_conclusion']['status']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
