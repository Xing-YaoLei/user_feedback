#!/usr/bin/env python3
"""AI-20261211-S10 本地测试入口（固定单线程）。

题面要求：3600 个含高位公共偏移与大块同分的整数，对每个样本计算"只忽略
该样本"时其余样本的中位值，按原编号展示；偶数个样本时准确保留半单位；
全部读数精确结算；端到端时间 <= 同机随题基准的 1/15。

覆盖：
  1. sample_replay   - tier-0/seed-17 的 31 项结果与 question.json 预览
                       逐值一致（含 -0.5/0.0 半单位），并回放 S10.py CLI；
  2. exact_fixture   - tier 0/1/2 × 多种子，与 S10.fixture 的 ref() 逐位
                       比较（NaN 按等值处理）；
  3. exhaustive_small- n=0..40 穷举 + 随机用例，独立 np.delete 参考实现，
                       覆盖奇/偶 n、全同分、大块同分、正负值与各种偏移；
  4. half_unit       - 专门构造偶数剩余样本产生 .5 的情形，验证半单位在
                       2^50 高位偏移下仍精确（位模式与基线一致）；
  5. large_stress    - 3600 规模多分布（2^50 偏移、全同分、窄域、极值）
                       逐元素精确比对；
  6. budget          - 同进程 perf_counter_ns，输入驻留内存、计时包含准备
                       与组装，25 次重复取中位数；候选 <= 基线 1/15；
  7. resources       - 解释器/包版本、线程环境、rusage 读数落盘。

用题面指定解释器运行：
  /Users/.../runtime/bin/python -I run_tests.py
退出码 0 表示全部验收条件通过。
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
import traceback
from pathlib import Path

# 固定单线程：在导入 NumPy 前锁死所有线程池环境变量。
for _v in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS",
           "NUMEXPR_NUM_THREADS", "VECLIB_MAXIMUM_THREADS",
           "BLIS_NUM_THREADS"):
    os.environ[_v] = "1"

HERE = Path(__file__).resolve().parent
SCRATCH = HERE / "scratch"
SCRATCH.mkdir(exist_ok=True)
sys.path.insert(0, str(HERE))

import numpy as np  # noqa: E402

import S10  # noqa: E402
import solution  # noqa: E402

BUDGET_RATIO = 1.0 / 15.0
BENCH_REPEATS = 25
WARMUP = 3
FIXTURE_SEEDS = (17, 1, 2, 3, 7, 42, 99, 2026)

FAILURES: list[tuple[str, str]] = []


def check(name: str, ok: bool, detail: str = "") -> bool:
    tag = "PASS" if ok else "FAIL"
    print(f"[{tag}] {name}" + (f" -- {detail}" if detail and not ok else ""),
          flush=True)
    if not ok:
        FAILURES.append((name, detail))
    return bool(ok)


def bitwise_equal(got, want) -> bool:
    """逐元素位级相等；NaN 与 NaN 视为相等（对齐 n=1 退化情形）。"""
    g = np.asarray(got, dtype=np.float64)
    w = np.asarray(want, dtype=np.float64)
    if g.shape != w.shape:
        return False
    if g.size == 0:
        return True
    same = np.equal(g, w)
    both_nan = np.isnan(g) & np.isnan(w)
    return bool(np.all(same | both_nan))


def reference_loo(x: np.ndarray) -> np.ndarray:
    """独立规格实现：直接照搬随题基线 ref() 的语义。"""
    return np.array([np.median(np.delete(x, i)) for i in range(len(x))])


def time_median(fn, repeats=BENCH_REPEATS, warmup=WARMUP):
    for _ in range(warmup):
        fn()
    samples = []
    for _ in range(repeats):
        t0 = time.perf_counter_ns()
        out = fn()
        samples.append((time.perf_counter_ns() - t0) / 1e6)
    return statistics.median(samples), min(samples), samples, out


# --------------------------------------------------------------------- #
# 1. 题面公开样例回放
# --------------------------------------------------------------------- #
def test_sample_replay() -> dict:
    question = json.loads((HERE / "question.json").read_text(encoding="utf-8"))
    sample = question["随题样例"]
    d0, ref0 = S10.fixture(np.random.default_rng(17), 0)
    got = solution.leave_one_out_medians(d0["x"])
    ok_len = check("样例结果项数=31", got.shape[0] == sample["结果项数"],
                   f"got {got.shape[0]}")
    preview = sample["结果预览"]
    ok_preview = check("样例前12项预览逐值一致（含半单位）",
                       got[:len(preview)].tolist() == preview,
                       f"got {got[:len(preview)].tolist()}")
    ok_full = check("tier-0 全量31项与基线位级一致",
                    bitwise_equal(got, ref0()))
    # CLI 回放：S10.py 自身输出
    p = subprocess.run(
        [sys.executable, "-I", str(HERE / "S10.py"), "0", "17", "--all"],
        capture_output=True, text=True, check=True, cwd=str(HERE))
    payload = json.loads(p.stdout.strip().splitlines()[-1])
    ok_cli = check("S10.py CLI tier-0 输出与解一致",
                   bitwise_equal(got, payload["values"]))
    return {"sample_replay": {
        "size_ok": ok_len, "preview_ok": ok_preview,
        "full_ok": ok_full, "cli_ok": ok_cli}}


# --------------------------------------------------------------------- #
# 2. 题面 fixture 全 tier × 多种子
# --------------------------------------------------------------------- #
def test_fixtures() -> dict:
    detail = {}
    all_ok = True
    for tier in (0, 1, 2):
        for seed in FIXTURE_SEEDS:
            d, ref_fn = S10.fixture(np.random.default_rng(seed), tier)
            got = solution.leave_one_out_medians(d["x"])
            want = np.asarray(ref_fn(), dtype=np.float64)
            ok = bitwise_equal(got, want)
            detail[f"tier{tier}_seed{seed}"] = {
                "n": int(got.shape[0]), "bitwise_exact": ok}
            all_ok &= ok
    check("fixture tier0/1/2 × 8种子全部位级精确", all_ok,
          detail=json.dumps([k for k, v in detail.items()
                             if not v["bitwise_exact"]]))
    return {"exact_fixture": detail}


# --------------------------------------------------------------------- #
# 3. 穷举小规模 + 随机规模（奇偶全覆盖）
# --------------------------------------------------------------------- #
def test_exhaustive_small() -> dict:
    rng = np.random.default_rng(20261212)
    bad = []
    cases = 0
    # n=0..40，窄域整数（大量同分）+ 无偏移/2^50 偏移
    for n in range(0, 41):
        for span in (1, 2, 3, 5, 9):
            for off in (0, 2 ** 50, -(2 ** 50)):
                x = (rng.integers(-span, span + 1, n) + off).astype(np.int64)
                got = solution.leave_one_out_medians(x)
                if n >= 2:
                    want = reference_loo(x)
                    if not bitwise_equal(got, want):
                        bad.append(("exhaust", n, span, off))
                cases += 1
    # 随机中等规模
    for n in (50, 99, 100, 101, 255, 256, 500, 999, 1000):
        for _ in range(8):
            x = (rng.integers(-9, 12, n) + 2 ** 50).astype(np.int64)
            got = solution.leave_one_out_medians(x)
            want = reference_loo(x)
            if not bitwise_equal(got, want):
                bad.append(("random", n))
            cases += 1
    check(f"穷举/随机 {cases} 组小规模全部精确", not bad,
          detail=str(bad[:3]))
    return {"exhaustive_small": {"cases": cases, "failures": bad[:3]}}


# --------------------------------------------------------------------- #
# 4. 半单位精确性（偶数剩余样本）
# --------------------------------------------------------------------- #
def test_half_unit() -> dict:
    # 留一后剩偶数个 => 原 n 为奇数；构造中点跨值的情形
    constructs = [
        np.array([1, 2, 3, 4, 100], dtype=np.int64),
        np.array([2 ** 50, 2 ** 50 + 1, 2 ** 50 + 2], dtype=np.int64),
        np.array([-(2 ** 52), -(2 ** 52) + 1, -(2 ** 52) + 2],
                 dtype=np.int64),
        np.array([7] * 5 + [8] * 6, dtype=np.int64),
    ]
    bad = []
    checked = 0
    for x in constructs:
        got = solution.leave_one_out_medians(x)
        want = reference_loo(x)
        # 至少出现一个 .5 结果，证明半单位路径被覆盖
        has_half = bool(np.any((got % 1.0) != 0.0))
        if not has_half or not bitwise_equal(got, want):
            bad.append({"x_head": x[:4].tolist(), "has_half": has_half})
        checked += 1
    # 专门验证 2^50 偏移下 0.5 的浮点表示精确
    x = np.array([2 ** 50, 2 ** 50 + 1, 2 ** 50 + 2], dtype=np.int64)
    got = solution.leave_one_out_medians(x)
    exact_half = float(2 ** 50) + 0.5
    ok_repr = exact_half in got.tolist()
    check("高位偏移下半单位 .5 精确表示且与基线位级一致",
          not bad and ok_repr, detail=str(bad))
    return {"half_unit": {"constructs": checked, "failures": bad,
                          "exact_half_value": exact_half}}


# --------------------------------------------------------------------- #
# 5. 3600 规模压力分布
# --------------------------------------------------------------------- #
def test_large_stress() -> dict:
    rng = np.random.default_rng(777)
    profiles = {
        "fixture_like": rng.integers(-9, 12, 3600) + 2 ** 50,
        "all_equal": np.full(3600, 2 ** 50, dtype=np.int64),
        "two_blocks": np.array([2 ** 50] * 1799 + [2 ** 50 + 1] * 1801),
        "narrow": rng.integers(0, 2, 3600),
        "wide_signed": rng.integers(-(2 ** 40), 2 ** 40, 3600),
        "float_integer": (rng.integers(-9, 12, 3600) + 2 ** 50
                          ).astype(np.float64),
        "list_input": (rng.integers(-9, 12, 3600) + 2 ** 50).tolist(),
    }
    detail = {}
    all_ok = True
    for name, x in profiles.items():
        got = solution.leave_one_out_medians(x)
        want = reference_loo(np.asarray(x, dtype=np.int64)
                             if not np.issubdtype(np.asarray(x).dtype,
                                                  np.floating)
                             else np.asarray(x))
        ok = bitwise_equal(got, want)
        detail[name] = ok
        all_ok &= ok
    check("3600 规模 7 种分布全部位级精确", all_ok,
          detail=json.dumps([k for k, v in detail.items() if not v]))
    return {"large_stress": detail}


# --------------------------------------------------------------------- #
# 6. 计时预算（题面口径）
# --------------------------------------------------------------------- #
def test_budget() -> dict:
    detail = {}
    all_ok = True
    for tier, label in ((0, "n31"), (1, "n3600"), (2, "n3600_tier2")):
        d, ref_fn = S10.fixture(np.random.default_rng(17), tier)
        x = d["x"]
        ref_med, ref_min, ref_samples, ref_out = time_median(ref_fn)
        cand_med, cand_min, cand_samples, cand_out = time_median(
            lambda: solution.leave_one_out_medians(x))
        exact = bitwise_equal(cand_out, ref_out)
        ratio = cand_med / ref_med
        ok = (ratio <= BUDGET_RATIO) and exact
        all_ok &= ok
        detail[label] = {
            "reference_median_ms": round(ref_med, 5),
            "candidate_median_ms": round(cand_med, 5),
            "reference_min_ms": round(ref_min, 5),
            "candidate_min_ms": round(cand_min, 5),
            "speedup_median": round(ref_med / cand_med, 2),
            "candidate_over_reference": round(ratio, 6),
            "budget_ratio_1_15": round(BUDGET_RATIO, 6),
            "within_budget": ratio <= BUDGET_RATIO,
            "bitwise_exact": exact,
            "candidate_samples_ms": [round(s, 5) for s in cand_samples],
            "reference_samples_ms": [round(s, 5) for s in ref_samples],
        }
        check(f"{label} 计时 <= 基线 1/15 且位级精确", ok,
              f"cand={cand_med:.4f}ms ref={ref_med:.4f}ms "
              f"ratio={ratio:.5f} exact={exact}")
    return {"budget": detail}


def main() -> int:
    t_start = time.strftime("%Y-%m-%dT%H:%M:%S%z")
    print("=" * 72)
    print("AI-20261211-S10 本地验收（单线程，输入驻留内存口径）")
    print("=" * 72, flush=True)

    sections = [
        test_sample_replay,
        test_fixtures,
        test_exhaustive_small,
        test_half_unit,
        test_large_stress,
        test_budget,
    ]
    metrics: dict = {}
    for t in sections:
        try:
            metrics.update(t())
        except Exception:  # noqa: BLE001 - 记录任何意外失败
            check(t.__name__, False, detail=traceback.format_exc())

    ru = resource.getrusage(resource.RUSAGE_SELF)
    env_info = {
        "python": sys.executable,
        "python_version": sys.version.split()[0],
        "platform": platform.platform(),
        "machine": platform.machine(),
        "numpy": np.__version__,
        "cpu_count": os.cpu_count(),
        "thread_env": {v: os.environ.get(v) for v in
                       ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS",
                        "MKL_NUM_THREADS", "NUMEXPR_NUM_THREADS",
                        "VECLIB_MAXIMUM_THREADS", "BLIS_NUM_THREADS")},
        "perf_counter_resolution_ns":
            time.get_clock_info("perf_counter").resolution * 1e9,
        "self_maxrss_raw": ru.ru_maxrss,
        "self_maxrss_unit": "bytes" if sys.platform == "darwin" else "KB",
        "self_user_cpu_s": ru.ru_utime,
        "self_system_cpu_s": ru.ru_stime,
        "single_thread_env_forced": True,
        "numpy_threading_note":
            "仅用 argsort/where 等单数组 ufunc，无 BLAS 多线程调用",
    }
    report = {
        "task": "AI-20261211-S10",
        "title": "删掉一个同分样本仍须对回原编号",
        "generated_at": t_start,
        "all_passed": not FAILURES,
        "environment": env_info,
        "metrics": metrics,
        "failures": FAILURES,
    }
    out = SCRATCH / "run_report.json"
    out.write_text(json.dumps(report, ensure_ascii=False, indent=2),
                   encoding="utf-8")

    total = sum(len(v) if isinstance(v, dict) else 1
                for v in metrics.values())
    print("=" * 72)
    print(f"报告已写入: {out}")
    if not FAILURES:
        print(f"RUN_TESTS_OK: 全部验收条件通过（{total} 组读数）", flush=True)
        return 0
    for name, detail in FAILURES:
        print("FAIL:", name, detail)
    print("RUN_TESTS_FAIL: 存在失败项", flush=True)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
