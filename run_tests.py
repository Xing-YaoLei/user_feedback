#!/usr/bin/env python3
"""本地测试入口 AI-20261211-N02 路径经过的公共祖先只算一次。

用指定解释器运行:
  /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro291-350-20261212/runtime/bin/python run_tests.py

检查项:
  1. 样例(variant 0, seed 17): 130 项结果, 指纹 10651937226459155754, 前 12 项与预览一致。
  2. 深链规模(variant 1/2, 46000 节点, 48000 查询): 快速路径与朴素基线逐值一致
     (由 bench 内部校验, 不一致时进程返回 41/42), 且快速路径中位耗时 <= 基线的 1/10。
"""
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
CXX = "/usr/bin/clang++"
SRC = HERE / "solution.cpp"
BIN = HERE / "solution"

EXPECTED_COUNT = 130
EXPECTED_FINGERPRINT = 10651937226459155754
EXPECTED_PREVIEW = [
    1789554105, 881798249, 775223545, 2054206880,
    270116065, 1425163662, 1908649396, 590166507,
    1928404575, 933328732, 1171262737, 1929106122,
]


def run(args):
    proc = subprocess.run(args, capture_output=True, text=True)
    return proc


def main():
    failures = []

    # 编译
    proc = run([CXX, "-std=c++17", "-O2", "-o", str(BIN), str(SRC)])
    if proc.returncode != 0:
        print("编译失败:")
        print(proc.stderr)
        return 1
    print("[ok] 编译通过 (/usr/bin/clang++ -std=c++17 -O2)")

    # 样例: 指纹与预览
    proc = run([str(BIN), "0", "17", "3", "values"])
    if proc.returncode != 0:
        failures.append(f"样例运行返回码 {proc.returncode}")
    else:
        lines = proc.stdout.strip().splitlines()
        count, fingerprint, slow_ms, fast_ms = lines[0].split()
        preview = [int(x) for x in lines[1].split()]
        if int(count) != EXPECTED_COUNT:
            failures.append(f"结果项数 {count} != {EXPECTED_COUNT}")
        if int(fingerprint) != EXPECTED_FINGERPRINT:
            failures.append(f"指纹 {fingerprint} != {EXPECTED_FINGERPRINT}")
        if preview != EXPECTED_PREVIEW:
            failures.append(f"预览不一致: {preview}")
        if not failures:
            print(f"[ok] 样例: {count} 项, 指纹 {fingerprint}, "
                  f"基线 {float(slow_ms):.3f} ms, 快速 {float(fast_ms):.3f} ms")

    # 深链规模: 一致性与 1/10 时限
    for variant in (1, 2):
        proc = run([str(BIN), str(variant), "17", "3"])
        if proc.returncode != 0:
            failures.append(f"variant {variant} 返回码 {proc.returncode} (快速/基线结果不一致或运行失败)")
            continue
        count, fingerprint, slow_ms, fast_ms = proc.stdout.split()
        slow_ms, fast_ms = float(slow_ms), float(fast_ms)
        ratio = fast_ms / slow_ms if slow_ms > 0 else float("inf")
        status = "ok" if ratio <= 0.1 else "FAIL"
        print(f"[{status}] variant {variant}: {count} 项, 指纹 {fingerprint}, "
              f"基线 {slow_ms:.2f} ms, 快速 {fast_ms:.2f} ms, 比值 {ratio:.4f}")
        if ratio > 0.1:
            failures.append(f"variant {variant} 快速路径用时为基线的 {ratio:.3f} 倍 (> 0.1)")

    if failures:
        print("\n失败项:")
        for f in failures:
            print(" -", f)
        return 1
    print("\n全部检查通过。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
