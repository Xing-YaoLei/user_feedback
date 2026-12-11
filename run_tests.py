#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
本地测试入口 — AI-20261211-N12 两个预测通道相抵后的联合码权重。

覆盖内容：
  1. 用题面指定编译器 /usr/bin/clang++ -std=c++17 -O2 分别编译
     随题基线 N12.cpp（O(n^2) 朴素 XOR 卷积）与优化解 solution.cpp（FWHT）。
  2. 功能正确性：
     - n=32 用例的结果项数、指纹、前 12 项预览与 question.json 公开样例逐项核对；
     - variant 0/1/2 × 多种子，对两个二进制的全部输出项（"all" 模式 8192 项）
       做逐值精确比对（有符号 64 位值，验证正负精确抵消、零权项不改变结果）。
  3. 性能：variant 1/2（n=8192）各做 3 轮、每轮程序内 7 次重复取中位数，
     要求优化解每轮中位数 <= 同机基线中位数 / 12（题面门槛）。
  4. 独立交叉验证：纯 Python 任意精度整数实现朴素 O(n^2) XOR 卷积与 FWHT，
     在边界输入（全零、单点、全 +50、±50 交替、随机）上互证，并核算
     int64 溢出边界。
  5. 资源与运行条件：单线程（源码无线程/OpenMP、编译无并行选项）、
     /usr/bin/time -l 常驻内存采样、编译器与机器信息、源码 sha256。

用法：  /Users/.../runtime/bin/python run_tests.py
退出码：0 全部通过；非 0 存在断言失败。
"""

import hashlib
import json
import os
import platform
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
BUILD = ROOT / "build"
BASELINE_SRC = ROOT / "N12.cpp"
SOLUTION_SRC = ROOT / "solution.cpp"
QUESTION = ROOT / "question.json"
CXX = "/usr/bin/clang++"
CXXFLAGS = ["-std=c++17", "-O2"]
SEEDS = [1, 17, 42, 12345, 999999]
VARIANTS = [0, 1, 2]
PERF_VARIANTS = [1, 2]
PERF_TRIALS = 3
PERF_REPEATS = 7
SPEED_TARGET = 12.0  # 优化解用时至多为基线的 1/12

failures = []
report = {"checks": [], "performance": [], "cross_checks": [], "environment": {}}


def check(name, ok, detail=""):
    status = "PASS" if ok else "FAIL"
    line = f"[{status}] {name}" + (f" — {detail}" if detail else "")
    print(line)
    report["checks"].append({"name": name, "status": status, "detail": detail})
    if not ok:
        failures.append(name)


def sha256_of(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def run_cmd(argv, **kw):
    return subprocess.run(argv, capture_output=True, text=True, cwd=ROOT, **kw)


def parse_harness(stdout: str):
    """解析 N12.cpp/solution.cpp bench 输出。返回 (项数, 指纹, 中位数ms, [全部值])。"""
    lines = stdout.strip().splitlines()
    head = lines[0].split()
    size, fingerprint, median_ms = int(head[0]), int(head[1]), float(head[2])
    values = []
    if len(lines) > 1:
        values = [int(x) for x in lines[1].split()]
    return size, fingerprint, median_ms, values


# ---------------------------------------------------------------- 环境与编译
print("=" * 78)
print("AI-20261211-N12 本地测试")
print("=" * 78)

BUILD.mkdir(exist_ok=True)
base_bin = BUILD / "baseline"
sol_bin = BUILD / "solution"

clang_ver = run_cmd([CXX, "--version"]).stdout.strip().splitlines()[0]
report["environment"] = {
    "python": sys.version.split()[0],
    "python_executable": sys.executable,
    "platform": platform.platform(),
    "machine": platform.machine(),
    "compiler": clang_ver,
    "compile_command": f"{CXX} {' '.join(CXXFLAGS)} <src> -o <bin>",
    "threading": "单进程单线程；源码不含 std::thread/pthread/OpenMP，编译无并行选项",
    "source_sha256": {
        "N12.cpp": sha256_of(BASELINE_SRC),
        "solution.cpp": sha256_of(SOLUTION_SRC),
    },
}
for k, v in report["environment"].items():
    print(f"  {k}: {v}")

for src, out in ((BASELINE_SRC, base_bin), (SOLUTION_SRC, sol_bin)):
    r = run_cmd([CXX, *CXXFLAGS, str(src), "-o", str(out)])
    check(f"编译 {src.name}", r.returncode == 0,
          (r.stderr.strip() or "无警告无错误")[:300])

# 静态确认单线程约束（按词匹配，避免 "compiler" 之类子串误命中）
import re
sol_text = SOLUTION_SRC.read_text()
base_text = BASELINE_SRC.read_text()
parallel_patterns = [r"std::thread", r"pthread", r"#\s*pragma\s+omp",
                     r"\basync\s*\(", r"std::async"]
leaked = [p for p in parallel_patterns if re.search(p, sol_text)]
check("优化解保持单线程（无线程/并行原语）", not leaked, f"命中: {leaked or '无'}")

# ---------------------------------------------------------------- 公开样例
q = json.loads(QUESTION.read_text())
r = run_cmd([str(sol_bin), "0", "17", "5", "values"])
size, fp, ms, preview = parse_harness(r.stdout)
check("样例结果项数 == 32", size == q["随题样例"]["结果项数"], f"实际 {size}")
check("样例指纹 == 2268401937998143620",
      fp == int(q["随题样例"]["结果指纹"]), f"实际 {fp}")
check("样例前 12 项预览逐项一致",
      preview[:12] == q["随题样例"]["结果预览"],
      f"实际 {preview[:12]}")

# 基线在样例上同样一致（确认同机参考本身复现公开样例）
r0 = run_cmd([str(base_bin), "0", "17", "1", "values"])
check("基线二进制同样复现公开样例指纹",
      parse_harness(r0.stdout)[1] == int(q["随题样例"]["结果指纹"]))

# ---------------------------------------------------------------- 全量逐值比对
print("-" * 78)
print("全量逐值精确比对（基线 O(n^2) vs FWHT，含全部 8192 个输出项）")
for variant in VARIANTS:
    for seed in SEEDS:
        rb = run_cmd([str(base_bin), str(variant), str(seed), "1", "all"])
        rs = run_cmd([str(sol_bin), str(variant), str(seed), "1", "all"])
        if rb.returncode != 0 or rs.returncode != 0:
            check(f"variant={variant} seed={seed} 可运行", False,
                  f"base rc={rb.returncode} sol rc={rs.returncode}")
            continue
        sb, fb, _, vb = parse_harness(rb.stdout)
        ss, fs, _, vs = parse_harness(rs.stdout)
        ok = (sb == ss and fb == fs and vb == vs and len(vb) == sb)
        check(f"variant={variant} seed={seed:>6} 全 {sb} 项逐值相等",
              ok, f"指纹 {fb} / 项数 {len(vb)}")

# ---------------------------------------------------------------- 性能门槛
print("-" * 78)
print(f"性能核验（n=8192，每轮程序内 {PERF_REPEATS} 次取中位数，共 {PERF_TRIALS} 轮）")
for variant in PERF_VARIANTS:
    base_med, sol_med = [], []
    for _ in range(PERF_TRIALS):
        rb = run_cmd([str(base_bin), str(variant), "17", str(PERF_REPEATS)])
        rs = run_cmd([str(sol_bin), str(variant), "17", str(PERF_REPEATS)])
        base_med.append(parse_harness(rb.stdout)[2])
        sol_med.append(parse_harness(rs.stdout)[2])
    ratios = [b / s for b, s in zip(base_med, sol_med)]
    entry = {
        "variant": variant,
        "baseline_ms_medians": base_med,
        "solution_ms_medians": sol_med,
        "speedup_per_trial": ratios,
        "worst_speedup": min(ratios),
        "required_speedup": SPEED_TARGET,
    }
    report["performance"].append(entry)
    print(f"  variant={variant}: 基线 {base_med} ms | 优化 {sol_med} ms")
    print(f"    各轮加速比 {[round(x, 1) for x in ratios]}，最差 {min(ratios):.1f}x "
          f"(门槛 {SPEED_TARGET:.0f}x，即优化用时 <= 基线/{int(SPEED_TARGET)})")
    check(f"variant={variant} 达到 12 倍门槛（每轮均满足）",
          all(x >= SPEED_TARGET for x in ratios),
          f"最差加速比 {min(ratios):.2f}x")

# ---------------------------------------------------------------- 独立交叉验证
print("-" * 78)
print("独立交叉验证（纯 Python 任意精度整数：朴素 O(n^2) vs FWHT）")


def py_naive_xor_conv(a, b):
    n = len(a)
    c = [0] * n
    for i, x in enumerate(a):
        for j, y in enumerate(b):
            c[i ^ j] += x * y
    return c


def py_fwht(f):
    n = len(f)
    h = 1
    while h < n:
        for i in range(0, n, h * 2):
            for j in range(i, i + h):
                u, v = f[j], f[j + h]
                f[j], f[j + h] = u + v, u - v
        h <<= 1
    return f


def py_fwht_xor_conv(a, b):
    n = len(a)
    fa, fb = py_fwht(list(a)), py_fwht(list(b))
    spec = [x * y for x, y in zip(fa, fb)]
    inv = py_fwht(spec)
    return [x // n for x in inv]  # FWHT 逆谱必被 n 整除


edge_cases = {
    "全零表": ([0] * 64, [0] * 64),
    "单点非零": ([7] + [0] * 63, [0] * 32 + [-9] + [0] * 31),
    "全 +50": ([50] * 64, [50] * 64),
    "正负 ±50 交替": ([50 if i % 2 == 0 else -50 for i in range(64)],
                  [50 if i % 3 == 0 else -50 for i in range(64)]),
    "含稀疏零权(模5置零)": (
        [(i * 7 % 101) - 50 if i % 5 else 0 for i in range(64)],
        [(i * 13 % 101) - 50 for i in range(64)]),
    "n=32 随机": (
        [((i * 37 + 11) % 101) - 50 for i in range(32)],
        [((i * 53 + 5) % 101) - 50 for i in range(32)]),
}
for name, (a, b) in edge_cases.items():
    ref = py_naive_xor_conv(a, b)
    got = py_fwht_xor_conv(a, b)
    check(f"边界用例「{name}」FWHT == 朴素卷积", got == ref,
          f"n={len(a)}，输出和={sum(got)}")

# int64 溢出边界核算（用非周期满幅 ±50 输入，避免谱位置正交导致乘积退化）
n = 8192
# 非周期的 ±50 模式（按位混洗构造），两表谱在大量频率非零，乘积非退化。
def sign50_a(i):
    return 50 if (bin(i).count("1") * 3 + i) % 2 == 0 else -50

def sign50_b(i):
    return 50 if (bin(i).count("1") * 5 + i * 3) % 2 == 0 else -50

a = [sign50_a(i) for i in range(n)]
b = [sign50_b(i) for i in range(n)]
fa = py_fwht(list(a))
fb = py_fwht(list(b))
max_spec_a = max(abs(x) for x in fa)
max_spec_b = max(abs(x) for x in fb)
spec = [x * y for x, y in zip(fa, fb)]
max_product = max(abs(x) for x in spec)
# 逆变换任意阶段中间量的上界：n * max|product|
bound_inverse = n * max_product
INT64_MAX = 2 ** 63 - 1
check("FWHT 谱分量上界 <= n*50 = 409600",
      max_spec_a <= n * 50 and max_spec_b <= n * 50,
      f"实测最大 |谱| a={max_spec_a} b={max_spec_b}")
check("谱乘积最大绝对值 <= (n*50)^2 ~ 1.68e11 且用例非退化(>0)",
      0 < max_product <= (n * 50) ** 2, f"实测 {max_product}")
check("逆变换中间量上界 < INT64_MAX", bound_inverse < INT64_MAX,
      f"上界 {bound_inverse} (~{bound_inverse:.2e}) vs {INT64_MAX} (~9.22e18)")
inv = py_fwht(list(spec))
check("逆谱各项可被 n 精确整除（无浮点、整除精确）",
      all(x % n == 0 for x in inv))
report["cross_checks"] = {
    "max_abs_spectrum_a": max_spec_a,
    "max_abs_spectrum_b": max_spec_b,
    "max_abs_spectrum_product": max_product,
    "inverse_intermediate_bound": bound_inverse,
    "int64_max": INT64_MAX,
}

# ---------------------------------------------------------------- 常驻内存采样
print("-" * 78)
try:
    tm = run_cmd(["/usr/bin/time", "-l", str(sol_bin), "1", "17", "3"])
    rss_line = [ln for ln in tm.stderr.splitlines() if "maximum resident set size" in ln]
    rss_kb = int(rss_line[0].split()[0]) if rss_line else None
    report["environment"]["solution_max_rss_bytes"] = rss_kb
    print(f"  优化解最大常驻内存（/usr/bin/time -l）: {rss_kb} 字节")
except Exception as exc:  # 平台差异不致失败
    print(f"  内存采样跳过: {exc}")

# ---------------------------------------------------------------- 汇总
print("=" * 78)
if failures:
    print(f"结论: 失败 {len(failures)} 项 -> {failures}")
    rc = 1
else:
    worst = min(min(e["worst_speedup"] for e in report["performance"]),
                float("inf"))
    print(f"结论: 全部通过。n=8192 最差轮次加速比 {worst:.1f}x，"
          f"满足题面 <= 基线 1/12 的要求；全部输出与基线逐值精确相等。")
    rc = 0

report_path = BUILD / "test_report.json"
report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2))
print(f"详细报告已写入 {report_path}")
sys.exit(rc)
