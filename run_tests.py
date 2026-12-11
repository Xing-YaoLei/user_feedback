#!/usr/bin/env python3
"""Local test entry point for AI-20261211-N26
(热门标签的三方共现算了两遍 — 2200 标签无向共现图的逐标签三角组数).

Run with the pinned interpreter (single-threaded task; this script itself only
orchestrates the single-threaded Clang binaries and stdlib checks):

    /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro291-350-20261212/runtime/bin/python -I run_tests.py

Checks, in order:

  0. build        - /usr/bin/clang++ -std=c++17 -O2 builds the unmodified
                    N26.cpp baseline, solution.cpp and tests/edge_test.cpp.
  1. edge cases   - 32 hand-built / deterministic-random / word-boundary
                    graphs; solution kernel compared point-by-point with the
                    original O(n^3) reference triple loop (tests/edge_test.cpp).
  2. sample        - variant 0 / seed 17 reproduces question.json's published
                    28 items, fingerprint 7854382043652141434 and the 12-value
                    preview, and an independent Python MT19937+bitset oracle
                    reproduces every one of the 28 values.
  3. pointwise     - solution vs the same-machine N26 reference on variants
                    0/1/2 and several seeds: identical item count, fingerprint
                    and EVERY printed value (mode "all"), not just a hash.
  4. budget        - full 2200-label cases (variants 1 and 2). Timing starts
                    with the deterministic input already resident in memory and
                    covers bitmap preparation + counting + result assembly
                    (the timed work() region inside each binary). We take the
                    median of in-process repeats per process, then the median
                    across interleaved process trials; the solution must be
                    strictly below 1/5 of the same-machine baseline ratio.
  5. resources     - best-effort peak RSS reading of the solution and child
                    resource usage, plus recorded build/run conditions.

Exit status is 0 only if every functional and budget check passes.
"""
from __future__ import annotations

import json
import os
import platform
import resource
import statistics
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
BUILD_DIR = os.path.join(HERE, ".rt_build")

# 报告含中文；在 LANG=C 的最小环境下也强制 UTF-8 输出，避免编码异常。
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
    except Exception:
        pass

CXX = "/usr/bin/clang++"
CXXFLAGS = ["-std=c++17", "-O2"]

BASE_SRC = os.path.join(HERE, "N26.cpp")          # 随题原始基线，保持不修改
SOL_SRC = os.path.join(HERE, "solution.cpp")      # 本题优化实现（同 CLI/计时框架）
EDGE_SRC = os.path.join(HERE, "tests", "edge_test.cpp")
QUESTION_SRC = os.path.join(HERE, "question.json")

PUBLISHED_ITEMS = 28
PUBLISHED_FP = 7854382043652141434
PUBLISHED_PREVIEW = [291, 291, 291, 291, 291, 304,
                      291, 291, 291, 291, 291, 291]

RATIO_LIMIT = 0.20          # 题面：总耗时低于同机随题基准的五分之一（严格小于）
INNER_REPEATS = 7           # 每个进程内 work() 重复次数，二进制报告其中位数
OUTER_TRIALS = 5            # 每个二进制/变体的进程试验次数，再取中位数
SUBPROCESS_TIMEOUT = 240

# (variant, seed) 逐点对照用例：0 是公开样例规模 n=28；1/2 是 n=2200 的两种图。
EQUIV_CASES = [(0, 17), (0, 3), (1, 17), (1, 1), (1, 42), (2, 17), (2, 7)]
BUDGET_CASES = [
    (1, 17, "variant1 n=2200 mod7 随机边较密 + 22 热标签强制共现"),
    (2, 17, "variant2 n=2200 mod11 随机边较疏 + 22 热标签强制共现"),
]

MASK64 = (1 << 64) - 1
GOLDEN = 0x9E3779B97F4A7C15


# ---------------------------------------------------------------------------
# 独立 Python 预言机：逐行复刻 std::mt19937 的初始化与扭转，以及 N26.cpp 的
# 确定性建图；用 Python 大整数位图按 out[v]=S(v)/2 计数。仅用于公开样例的
# 全值独立核对和两个 2200 用例的指纹核对（不依赖 N26.cpp）。
# ---------------------------------------------------------------------------
class MT19937:
    def __init__(self, seed: int):
        self.mt = [0] * 624
        self.mt[0] = seed & 0xFFFFFFFF
        for i in range(1, 624):
            self.mt[i] = (1812433253 * (self.mt[i - 1] ^ (self.mt[i - 1] >> 30)) + i) & 0xFFFFFFFF
        self.idx = 624

    def gen(self) -> int:
        if self.idx >= 624:
            mt = self.mt
            for i in range(624):
                y = (mt[i] & 0x80000000) | (mt[(i + 1) % 624] & 0x7FFFFFFF)
                mt[i] = mt[(i + 397) % 624] ^ (y >> 1)
                if y & 1:
                    mt[i] ^= 0x9908B0DF
            self.idx = 0
        y = self.mt[self.idx]
        self.idx += 1
        y ^= y >> 11
        y ^= (y << 7) & 0x9D2C5680
        y ^= (y << 15) & 0xEFC60000
        y ^= y >> 18
        return y & 0xFFFFFFFF


def oracle_graph(kind: int, seed: int):
    rng = MT19937(seed)
    n = 2200 if kind else 28
    mod = 11 if kind == 2 else 7
    adj = [0] * n
    for i in range(n):
        for j in range(i + 1, n):
            if (rng.gen() % mod) == 0 or (i < 22 and j % 13 != 0):
                adj[i] |= 1 << j
                adj[j] |= 1 << i
    return n, adj


def oracle_counts(n: int, adj):
    out = [0] * n
    for v in range(n):
        s = 0
        bits = adj[v]
        while bits:
            b = bits & -bits
            u = b.bit_length() - 1
            bits ^= b
            s += (adj[v] & adj[u]).bit_count()
        assert s % 2 == 0
        out[v] = s // 2
    return out


def fingerprint(values) -> int:
    fp = 0x1F123BB5
    for v in values:
        fp ^= (v + GOLDEN + ((fp << 6) & MASK64) + (fp >> 2)) & MASK64
        fp &= MASK64
    return fp


# ---------------------------------------------------------------------------
# 子进程工具
# ---------------------------------------------------------------------------
def run_proc(argv, timeout=SUBPROCESS_TIMEOUT, env=None):
    p = subprocess.run(argv, capture_output=True, text=True, timeout=timeout, env=env)
    if p.returncode != 0:
        raise RuntimeError(
            f"command failed ({p.returncode}): {' '.join(map(str, argv))}\n"
            f"--- stdout ---\n{p.stdout[-4000:]}\n--- stderr ---\n{p.stderr[-4000:]}"
        )
    return p


def compile_cpp(src: str, out: str, extra=()):
    argv = [CXX, *CXXFLAGS, *extra, "-o", out, src]
    p = subprocess.run(argv, capture_output=True, text=True, timeout=180)
    if p.returncode != 0:
        raise RuntimeError(f"compile failed: {' '.join(argv)}\n{p.stderr[-6000:]}")
    return out


def head_and_values(stdout: str):
    lines = stdout.splitlines()
    head = lines[0].split()
    n = int(head[0])
    fp = int(head[1])
    ms = float(head[2]) if len(head) > 2 else None
    values = None
    if len(lines) > 1 and lines[1].strip():
        values = [int(x) for x in lines[1].split()]
    return n, fp, ms, values


def run_binary(binary: str, variant: int, seed: int, repeats: int, mode: str | None = None):
    argv = [binary, str(variant), str(seed), str(repeats)]
    if mode:
        argv.append(mode)
    p = run_proc(argv)
    return head_and_values(p.stdout)


def try_time_lRSS(binary: str, variant: int, seed: int):
    """Best-effort peak RSS (bytes on macOS) via /usr/bin/time -l."""
    try:
        p = subprocess.run(["/usr/bin/time", "-l", binary, str(variant), str(seed), "1"],
                           capture_output=True, text=True, timeout=120)
        rss = None
        for line in p.stderr.splitlines():
            if "maximum resident set size" in line:
                rss = int(line.strip().split()[0])
                break
        return {"rss_bytes": rss, "returncode": p.returncode}
    except Exception as exc:  # resource reading must never fail the gate
        return {"rss_bytes": None, "error": repr(exc)}


# ---------------------------------------------------------------------------
# 检查项
# ---------------------------------------------------------------------------
def check_build(paths) -> dict:
    t0 = time.perf_counter()
    base_bin = compile_cpp(BASE_SRC, paths["base"])
    sol_bin = compile_cpp(SOL_SRC, paths["sol"])
    edge_bin = compile_cpp(EDGE_SRC, paths["edge"],
                          extra=["-DN26_SOLUTION_NO_MAIN", SOL_SRC])
    clang_ver = run_proc([CXX, "--version"]).stdout.splitlines()[0]
    return {
        "name": "build",
        "pass": True,
        "detail": {
            "cxx": CXX, "flags": CXXFLAGS, "clang": clang_ver,
            "binaries": {"base": base_bin, "solution": sol_bin, "edge": edge_bin},
            "build_seconds": round(time.perf_counter() - t0, 3),
        },
    }


def check_edge_cases(edge_bin: str) -> dict:
    p = run_proc([edge_bin], timeout=120)
    out = p.stdout
    ok = (p.returncode == 0 and "ALL EDGE CASES PASS" in out)
    passed = [ln for ln in out.splitlines() if ln.startswith("PASS")]
    failed = [ln for ln in out.splitlines() if ln.startswith("FAIL")]
    summary_line = next((ln for ln in out.splitlines() if "edge checks:" in ln), "")
    return {"name": "edge_cases", "pass": bool(ok),
            "detail": {"pass_count": len(passed), "failures": failed,
                       "summary": summary_line.strip(), "tail": out.strip().splitlines()[-3:]}}


def check_sample(sol_bin: str) -> dict:
    with open(QUESTION_SRC, "r", encoding="utf-8") as f:
        q = json.load(f)
    pub = q["随题样例"]
    q_items = int(pub["结果项数"])
    q_fp = int(pub["结果指纹"])
    q_preview = [int(x) for x in pub["结果预览"]]

    # n=28，用 "all" 取全部 28 个值：前 12 个对公开预览，全部 28 个对独立预言机。
    n, fp, _ms, vals = run_binary(sol_bin, 0, 17, 3, "all")
    sol_preview = vals[:12] if vals else []
    ok_pub = (q_items == PUBLISHED_ITEMS == n and q_fp == PUBLISHED_FP == fp
              and q_preview == PUBLISHED_PREVIEW == sol_preview)

    # 独立 Python 预言机核对公开样例的全部 28 个值（逐点，而非仅指纹）。
    on, oadj = oracle_graph(0, 17)
    oval = oracle_counts(on, oadj)
    ofp = fingerprint(oval)
    oracle_ok = (on == n and ofp == q_fp and oval == vals)

    # 原始基线在同一公开用例上也必须给出公开指纹（确认基线材料未被改动/环境可复现）。
    # base 二进制路径由 main 注入。
    return {"name": "sample_replay", "pass": bool(ok_pub and oracle_ok),
            "detail": {"items": n, "fingerprint": fp,
                       "published_items": q_items, "published_fp": q_fp,
                       "preview": sol_preview, "published_preview": q_preview,
                       "oracle_items": on, "oracle_fp": ofp,
                       "oracle_all28_match": bool(oracle_ok)}}


def check_baseline_sample_fp(base_bin: str) -> dict:
    n, fp, _ms, vals = run_binary(base_bin, 0, 17, 3, "values")
    ok = (n == PUBLISHED_ITEMS and fp == PUBLISHED_FP
          and (vals or [])[:12] == PUBLISHED_PREVIEW)
    return {"name": "baseline_sample_integrity", "pass": bool(ok),
            "detail": {"items": n, "fingerprint": fp, "preview": (vals or [])[:12]}}


def check_pointwise(base_bin: str, sol_bin: str) -> dict:
    rows = []
    all_ok = True
    for kind, seed in EQUIV_CASES:
        bn, bf, bms, bv = run_binary(base_bin, kind, seed, 1, "all")
        sn, sf, sms, sv = run_binary(sol_bin, kind, seed, 1, "all")
        count_same = (bn == sn)
        fp_same = (bf == sf)
        values_same = (bv is not None and sv is not None and bv == sv)
        # 对 seed=17 的两个 2200 用例再与独立 Python 位图预言机指纹核对。
        oracle_fp = None
        if seed == 17 and kind in (1, 2):
            on, oadj = oracle_graph(kind, seed)
            oracle_fp = fingerprint(oracle_counts(on, oadj))
            oracle_ok = (oracle_fp == sf)
        else:
            oracle_ok = True
        ok = count_same and fp_same and values_same and oracle_ok
        all_ok = all_ok and ok
        rows.append({"variant": kind, "seed": seed, "n": sn,
                     "base_fp": bf, "sol_fp": sf,
                     "fingerprint_equal": fp_same, "item_count_equal": count_same,
                     "all_values_equal": values_same,
                     "printed_values": len(sv) if sv else 0,
                     "oracle_fp": oracle_fp, "oracle_match": oracle_ok,
                     "base_single_ms": round(bms, 3) if bms else None,
                     "sol_single_ms": round(sms, 3) if sms else None})
    return {"name": "pointwise_equivalence", "pass": bool(all_ok), "detail": {"cases": rows}}


def check_budget(base_bin: str, sol_bin: str) -> dict:
    variants = []
    all_ok = True
    for kind, seed, label in BUDGET_CASES:
        b_samples, s_samples = [], []
        for trial in range(OUTER_TRIALS):
            # 交替顺序，抵消机器负载随时间漂移对比值的影响。
            if trial % 2 == 0:
                _, _, bm, _ = run_binary(base_bin, kind, seed, INNER_REPEATS)
                _, _, sm, _ = run_binary(sol_bin, kind, seed, INNER_REPEATS)
            else:
                _, _, sm, _ = run_binary(sol_bin, kind, seed, INNER_REPEATS)
                _, _, bm, _ = run_binary(base_bin, kind, seed, INNER_REPEATS)
            b_samples.append(bm)
            s_samples.append(sm)
        b_med = statistics.median(b_samples)
        s_med = statistics.median(s_samples)
        ratio = s_med / b_med if b_med > 0 else float("inf")
        ok = ratio < RATIO_LIMIT
        all_ok = all_ok and ok
        variants.append({
            "variant": kind, "label": label, "seed": seed,
            "inner_repeats_per_process": INNER_REPEATS, "outer_trials": OUTER_TRIALS,
            "baseline_median_ms": round(b_med, 4),
            "solution_median_ms": round(s_med, 4),
            "baseline_process_medians_ms": [round(x, 4) for x in b_samples],
            "solution_process_medians_ms": [round(x, 4) for x in s_samples],
            "ratio": round(ratio, 5), "speedup": round(1.0 / ratio, 2) if ratio > 0 else None,
            "limit_strict_lt": RATIO_LIMIT, "pass": bool(ok),
        })
    rss_sol = try_time_lRSS(sol_bin, 1, 17)
    rss_base = try_time_lRSS(base_bin, 1, 17)
    return {"name": "budget_1_of_5", "pass": bool(all_ok),
            "detail": {"variants": variants, "rss_solution_v1": rss_sol,
                       "rss_baseline_v1": rss_base,
                       "rusage_children_maxrss": resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss}}


def environment_record() -> dict:
    clang = "unknown"
    try:
        clang = run_proc([CXX, "--version"]).stdout.splitlines()[0]
    except Exception:
        pass
    return {
        "python": sys.version.split()[0],
        "python_executable": sys.executable,
        "platform": platform.platform(),
        "machine": platform.machine(),
        "processor": platform.processor(),
        "cpu_count_logical": os.cpu_count(),
        "clang": clang,
        "cxx_flags": CXXFLAGS,
        "cwd": os.getcwd(),
        "time": time.strftime("%Y-%m-%d %H:%M:%S"),
    }


def main() -> int:
    os.makedirs(BUILD_DIR, exist_ok=True)
    started = time.perf_counter()
    report = {"task": "AI-20261211-N26", "entry": "run_tests.py",
              "environment": environment_record(), "checks": []}
    paths = {
        "base": os.path.join(BUILD_DIR, "N26_base"),
        "sol": os.path.join(BUILD_DIR, "N26_solution"),
        "edge": os.path.join(BUILD_DIR, "edge_test"),
    }
    try:
        print("=" * 78)
        print("AI-20261211-N26 三角组逐标签计数：本地对照断言与性能核验")
        print("解释器:", report["environment"]["python_executable"],
              report["environment"]["python"])
        print("环境  :", report["environment"]["platform"],
              report["environment"]["machine"], "|", report["environment"]["clang"])
        print("编译  :", CXX, " ".join(CXXFLAGS), "（单线程）")
        print("=" * 78)

        build = check_build(paths)
        report["checks"].append(build)
        print(f"\n[build] OK ({build['detail']['build_seconds']}s)")

        edge = check_edge_cases(paths["edge"])
        report["checks"].append(edge)
        print(f"\n[edge cases] {edge['detail']['summary']}")
        for line in edge["detail"]["tail"]:
            print("  " + line)
        print("  ->", "ALL EDGE CASES PASS" if edge["pass"] else "EDGE FAILURES")

        base_int = check_baseline_sample_fp(paths["base"])
        report["checks"].append(base_int)
        base_status = "OK" if base_int["pass"] else "MISMATCH"
        print(f"\n[baseline integrity] n={base_int['detail']['items']} "
              f"fp={base_int['detail']['fingerprint']} "
              f"preview={base_int['detail']['preview']} -> {base_status}")

        sample = check_sample(paths["sol"])
        report["checks"].append(sample)
        d = sample["detail"]
        print("\n[public sample: variant0 seed17 vs question.json]")
        print(f"  items={d['items']} (published {d['published_items']})")
        print(f"  fp   ={d['fingerprint']} (published {d['published_fp']})")
        print(f"  preview={d['preview']}")
        sample_status = "OK" if sample["pass"] else "FAIL"
        print(f"  independent Python oracle: n={d['oracle_items']} fp={d['oracle_fp']} "
              f"all28_match={d['oracle_all28_match']} -> {sample_status}")

        pw = check_pointwise(paths["base"], paths["sol"])
        report["checks"].append(pw)
        print("\n[pointwise equivalence: solution vs unmodified N26 reference]")
        print(f"  {'variant':>8} {'seed':>10} {'n':>5} {'fp_equal':>9} "
              f"{'all_values':>11} {'oracle':>7} {'base_ms':>9} {'sol_ms':>8}")
        for r in pw["detail"]["cases"]:
            print(f"  {r['variant']:>8} {r['seed']:>10} {r['n']:>5} "
                  f"{str(r['fingerprint_equal']):>9} {str(r['all_values_equal']):>11} "
                  f"{str(r['oracle_match']):>7} "
                  f"{(r['base_single_ms'] if r['base_single_ms'] is not None else 0):>9.3f} "
                  f"{(r['sol_single_ms'] if r['sol_single_ms'] is not None else 0):>8.3f}")
        print("  ->", "ALL POINTWISE MATCH" if pw["pass"] else "POINTWISE MISMATCH")

        budget = check_budget(paths["base"], paths["sol"])
        report["checks"].append(budget)
        print(f"\n[budget: median solution time < {RATIO_LIMIT:.0%} of same-machine baseline]")
        for v in budget["detail"]["variants"]:
            print(f"  variant {v['variant']} {v['label']}")
            print(f"    baseline median {v['baseline_median_ms']:9.3f} ms "
                  f"(process medians {v['baseline_process_medians_ms']})")
            print(f"    solution median {v['solution_median_ms']:9.3f} ms "
                  f"(process medians {v['solution_process_medians_ms']})")
            print(f"    ratio={v['ratio']:.4f}  speedup={v['speedup']}x  "
                  f"limit<{RATIO_LIMIT:.2f} -> {'PASS' if v['pass'] else 'FAIL'}")
        rss = budget["detail"]["rss_solution_v1"]
        if rss.get("rss_bytes"):
            print(f"  resource: solution peak RSS ~ {rss['rss_bytes']/1024/1024:.1f} MiB "
                  f"(/usr/bin/time -l, variant1); children maxrss(raw)="
                  f"{budget['detail']['rusage_children_maxrss']}")
        else:
            print(f"  resource reading unavailable: {rss}")

        overall = all(c.get("pass", False) for c in report["checks"])
        report["pass"] = overall
        report["elapsed_seconds"] = round(time.perf_counter() - started, 2)
        report_path = os.path.join(HERE, "test_report.json")
        try:
            with open(report_path, "w", encoding="utf-8") as f:
                json.dump(report, f, ensure_ascii=False, indent=2)
            print(f"\n[report] wrote {report_path}")
        except Exception as exc:
            print(f"\n[report] could not write JSON report: {exc!r}")

        print("\n" + ("ALL TESTS PASSED" if overall else
                      f"FAILURES: {[c['name'] for c in report['checks'] if not c.get('pass')]}"))
        print(f"elapsed {report['elapsed_seconds']}s")
        return 0 if overall else 1

    except Exception as exc:
        report["pass"] = False
        report["fatal_error"] = repr(exc)
        try:
            with open(os.path.join(HERE, "test_report.json"), "w", encoding="utf-8") as f:
                json.dump(report, f, ensure_ascii=False, indent=2)
        except Exception:
            pass
        print(f"\nFATAL: {exc}", file=sys.stderr)
        return 2
    finally:
        shutil_rmtree(BUILD_DIR)


def shutil_rmtree(path: str) -> None:
    import shutil
    shutil.rmtree(path, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
