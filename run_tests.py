#!/usr/bin/env python3
"""AI-003《全遮挡注意力行夹在有效查询之间》本地验收入口。

运行（题目指定解释器）：
    /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python run_tests.py
也可用任意 Python 3.11 + PyTorch 2.2.2 CPU 单线程环境运行：
    python run_tests.py

本脚本按 question.json 的公开验收条件执行：
  1. 随题样例 make(False, False, 13) 前四项与题面公布值逐项核对；
  2. make(A,B,seed) 四种组合 × 复核种子 13/61/97（另加 7/42/2026 冗余），
     与 fixture.reference 做 binary64 逐项比较（atol=rtol=1e-9，
     并记录最大绝对/相对误差）；
  3. 全遮挡行精确返回 [0,0,0] 与无效标志，夹在中间的有效邻行正常；
     含 n=1 时由 mod7 全遮挡的边界行；
  4. 行重排后按 z 中原始 ID 回配，结果与原批/参考一致；
  5. 子批拆分、乱序到达、long_row 三行分开/逆序到达均按 ID 对齐；
  6. long_row(16511 列) 精度与参考一致；
  7. PyTorch CPU profiler(profile_memory=True) 下，每次 solve 调用中
     单个算子正向 self_cpu_memory_usage 最大值 ≤ 32768 字节
     （torch.profiler 与 torch.autograd.profiler 两条读取路径都核）；
  8. 确定性（两次调用逐位一致）。

运行结束写出 test_report.json 与 test_run.log，并以退出码表示成败
（0 全部通过，1 存在失败）。
"""

from __future__ import annotations

import json
import os
import platform
import sys
import time
import traceback
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

# 单线程，与题面环境前置一致（fixture 导入时也会设置一次）。
os.environ.setdefault("OMP_NUM_THREADS", "1")
os.environ.setdefault("MKL_NUM_THREADS", "1")

import torch  # noqa: E402

torch.set_num_threads(1)

import fixture  # noqa: E402
import solution  # noqa: E402

TOL = 1e-9
MEM_LIMIT = 32768
REVIEW_SEEDS = (13, 61, 97)      # 13 公开小例；61、97 为题库使用说明中的复核种子
EXTRA_SEEDS = (7, 42, 2026)      # 额外冗余种子，扩大覆盖
ALL_SEEDS = REVIEW_SEEDS + EXTRA_SEEDS

REPORT: dict = {
    "task": "AI-003",
    "title": "全遮挡注意力行夹在有效查询之间",
    "started_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
    "python": sys.version.split()[0],
    "executable": sys.executable,
    "torch": torch.__version__,
    "num_threads": torch.get_num_threads(),
    "platform": platform.platform(),
    "machine": platform.machine(),
    "tolerance": {"atol": TOL, "rtol": TOL},
    "mem_limit_bytes": MEM_LIMIT,
    "chunk_cols": solution.CHUNK_COLS,
    "checks": [],
    "numerical": [],
    "memory": [],
    "baseline_memory": [],
    "failures": [],
}


class Tee:
    """同时写 stdout 与 test_run.log，保留本次运行的完整文字证据。"""

    def __init__(self, log_path: Path):
        self._log = open(log_path, "w", encoding="utf-8")
        self._stdout = sys.stdout
        self._stderr = sys.stderr

    def write(self, s):
        self._stdout.write(s)
        self._log.write(s)

    def flush(self):
        self._stdout.flush()
        self._log.flush()

    def close(self):
        # 先恢复原始流，再关闭日志，避免解释器退出时向已关闭文件写入。
        sys.stdout = self._stdout
        sys.stderr = self._stderr
        try:
            self._log.flush()
            self._log.close()
        except Exception:
            pass


_LOG_TEE = Tee(HERE / "test_run.log")
sys.stdout = _LOG_TEE
sys.stderr = _LOG_TEE  # Python 层异常/警告也进日志；C++ STAGE 日志仍走 fd2


def log(msg: str = "") -> None:
    print(msg, flush=True)


def record_check(name: str, ok: bool, detail: str = "") -> bool:
    REPORT["checks"].append({"name": name, "ok": bool(ok), "detail": detail})
    if not ok:
        REPORT["failures"].append(f"{name}: {detail}")
    log(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f" -- {detail}" if detail else ""))
    return bool(ok)


def max_errors(got: torch.Tensor, ref: torch.Tensor):
    abs_err = (got - ref).abs()
    rel_err = abs_err / ref.abs().clamp_min(1e-300)
    sum_err = abs_err + rel_err  # 题面“绝对误差和相对误差……按二者之和判定”
    return (
        float(abs_err.max().item()),
        float(rel_err.max().item()),
        float(sum_err.max().item()),
    )


def assert_numeric(name: str, got: torch.Tensor, ref: torch.Tensor,
                   strict_sample: bool = False, sample_tol: float = TOL) -> bool:
    got = got.detach().cpu().double()
    ref = ref.detach().cpu().double()
    if got.shape != ref.shape:
        return record_check(name, False, f"shape {tuple(got.shape)} != ref {tuple(ref.shape)}")
    max_abs, max_rel, max_sum = max_errors(got, ref)
    allclose = torch.allclose(got, ref, atol=TOL, rtol=TOL)
    detail = (f"shape={tuple(got.shape)} dtype={got.dtype} "
              f"max_abs={max_abs:.3e} max_rel={max_rel:.3e} max(abs+rel)={max_sum:.3e} "
              f"allclose(atol=rtol=1e-9)={allclose}")
    ok = allclose and got.dtype == torch.float64
    if strict_sample:
        ok = ok and torch.allclose(got, ref, atol=sample_tol, rtol=sample_tol)
        detail += f" strict@{sample_tol}={torch.allclose(got, ref, atol=sample_tol, rtol=sample_tol)}"
    REPORT["numerical"].append({"name": name, "max_abs": max_abs,
                                "max_rel": max_rel, "max_abs_plus_rel": max_sum,
                                "allclose_1e9": bool(allclose)})
    return record_check(name, ok, detail)


def profile_memory_torch(data, repeats: int = 1):
    """用 torch.profiler 读取每个 CPU 算子事件的 self_cpu_memory_usage。"""
    solution.solve(data)  # 预热：输入已先构造，计时/计量从正式调用开始
    worst = -1
    top_events = []
    for _ in range(repeats):
        with torch.profiler.profile(
            activities=[torch.profiler.ProfilerActivity.CPU],
            profile_memory=True,
        ) as prof:
            solution.solve(data)
        events = prof.events()
        op_events = [
            e for e in events
            if e.device_type == torch.autograd.DeviceType.CPU
            and not e.name.startswith("[")
            and not e.name.startswith("ProfilerStep")
        ]
        ranked = sorted(op_events, key=lambda e: e.self_cpu_memory_usage, reverse=True)
        for e in ranked[:5]:
            if e.self_cpu_memory_usage > worst:
                worst = int(e.self_cpu_memory_usage)
        top_events = [
            {"name": e.name, "self_cpu_memory_usage": int(e.self_cpu_memory_usage),
             "cpu_memory_usage": int(e.cpu_memory_usage)}
            for e in ranked[:8]
        ]
    return max(worst, 0), top_events


def profile_memory_autograd(data):
    """交叉路径：torch.autograd.profiler（同一 Kineto 解析器的另一入口）。"""
    solution.solve(data)
    with torch.autograd.profiler.profile(
        enabled=True, use_kineto=True, profile_memory=True
    ) as prof:
        solution.solve(data)
    op_events = [
        e for e in prof.function_events
        if e.device_type == torch.autograd.DeviceType.CPU
        and not e.name.startswith("[")
        and not e.name.startswith("ProfilerStep")
    ]
    ranked = sorted(op_events, key=lambda e: e.self_cpu_memory_usage, reverse=True)
    return max(int(e.self_cpu_memory_usage) for e in op_events), [
        {"name": e.name, "self_cpu_memory_usage": int(e.self_cpu_memory_usage)}
        for e in ranked[:5]
    ]


def check_memory_case(case_name: str, data, api: str = "torch", repeats: int = 1) -> bool:
    try:
        if api == "torch":
            worst, top = profile_memory_torch(data, repeats=repeats)
        else:
            worst, top = profile_memory_autograd(data)
    except Exception as exc:  #  profiler 本身异常算失败并保留堆栈
        REPORT["memory"].append({"case": case_name, "api": api, "error": repr(exc)})
        return record_check(f"memory[{case_name}/{api}]", False, f"profiler raised {exc!r}")
    ok = worst <= MEM_LIMIT
    REPORT["memory"].append({"case": case_name, "api": api,
                            "max_self_cpu_memory_usage": worst,
                            "limit": MEM_LIMIT, "pass": ok, "top": top})
    return record_check(
        f"memory[{case_name}/{api}]", ok,
        f"max self_cpu_memory_usage={worst}B (limit {MEM_LIMIT}B, margin {MEM_LIMIT - worst}B); "
        f"top={[(t['name'], t['self_cpu_memory_usage']) for t in top[:3]]}",
    )


def ids_of(z: torch.Tensor):
    return [int(v) for v in z.reshape(-1).tolist()]


def run() -> int:
    t_start = time.time()
    log("=" * 78)
    log("AI-003 本地验收 run_tests.py")
    log(f"python={sys.executable} ({sys.version.split()[0]}) torch={torch.__version__} "
        f"threads={torch.get_num_threads()} platform={platform.platform()}")
    log(f"tolerance=atol+rtol {TOL:.0e}; mem limit={MEM_LIMIT}B; chunk={solution.CHUNK_COLS} cols")
    log("=" * 78)

    question = json.loads((HERE / "question.json").read_text(encoding="utf-8"))

    # ------------------------------------------------------------------
    # 1. 随题公开样例：make(False, False, 13) 的前四项与题面公布值
    # ------------------------------------------------------------------
    log("\n-- 1. 随题样例（question.json 前四项）--")
    sample_data = fixture.make(False, False, 13)
    sample_got = solution.solve(sample_data)
    published = question["随题样例"]["前四项"]
    pub_tensor = torch.tensor(published, dtype=torch.float64)
    sample_first4 = sample_got[:4]
    sample_ok = torch.allclose(sample_first4, pub_tensor, atol=1e-12, rtol=1e-12)
    record_check(
        "public-sample-first4",
        sample_ok and int(question["随题样例"]["结果总项数"]) == sample_got.shape[0],
        f"rows={sample_got.shape[0]} (published total={question['随题样例']['结果总项数']}); "
        f"max diff vs published literals={float((sample_first4 - pub_tensor).abs().max()):.3e}",
    )
    for i, row in enumerate(sample_got.tolist()):
        log(f"  row{i}: {row}")

    # ------------------------------------------------------------------
    # 2. 四种 (A,B) 组合 × 复核种子，逐项对照 fixture.reference
    # ------------------------------------------------------------------
    log("\n-- 2. make(A,B,seed) 四组合 × 种子 13/61/97 (+冗余) 数值对照 --")
    grid_data = {}
    for a in (0, 1):
        for b in (0, 1):
            for seed in ALL_SEEDS:
                name = f"make(A={a},B={b},seed={seed})"
                data = fixture.make(a, b, seed)
                grid_data[(a, b, seed)] = data
                ref = fixture.reference(data)
                got = solution.solve(data)
                assert_numeric(f"numeric[{name}]", got, ref)

    # ------------------------------------------------------------------
    # 3. 全遮挡行精确零值 + 标题场景（夹在有效查询之间）+ 极端 n=1
    # ------------------------------------------------------------------
    log("\n-- 3. 全遮挡行 / 邻行 / 边界掩码 --")
    masked_rows_checked = 0
    for (a, b, seed), data in grid_data.items():
        r, c, z = data
        got = solution.solve(data)
        zids = ids_of(z)
        for i, zid in enumerate(zids):
            if zid % 11 == 0:  # 参考掩码第二联项为假 -> 整行遮挡
                masked_rows_checked += 1
                exact_zero = torch.equal(got[i], torch.zeros(3, dtype=torch.float64))
                record_check(
                    f"masked-zero[{a},{b},s{seed},z={zid}]",
                    exact_zero and float(got[i, 2]) == 0.0,
                    f"out={got[i].tolist()}",
                )
    record_check("masked-row-count", masked_rows_checked >= 12,
                 f"共核对 {masked_rows_checked} 个 z%11==0 的全遮挡行（期望 ≥12）")

    # 标题场景：ID=11 的行（z%11==0）全遮挡，夹在 ID=10、12 两个有效行之间
    g = torch.Generator().manual_seed(233)
    sandw = (
        torch.randn(3, 41, generator=g, dtype=torch.float64),
        torch.arange(41)[None, :],
        torch.tensor([[10], [11], [12]]),
    )
    sandw_ref = fixture.reference(sandw)
    sandw_got = solution.solve(sandw)
    assert_numeric("sandwiched-ID11-vs-reference", sandw_got, sandw_ref)
    record_check(
        "sandwiched-middle-exact-zero",
        torch.equal(sandw_got[1], torch.zeros(3, dtype=torch.float64))
        and sandw_got[0, 2] == 1.0 and sandw_got[2, 2] == 1.0,
        f"id10={sandw_got[0].tolist()} id11={sandw_got[1].tolist()} id12={sandw_got[2].tolist()}",
    )

    # 极端边界：n=1 时 z=7 虽不满足 z%11==0，但 (c+z)%7==0 使唯一位置被遮挡
    edge = (
        torch.tensor([[1.25], [-0.5], [3.0]], dtype=torch.float64),
        torch.arange(1)[None, :],
        torch.tensor([[7], [1], [0]]),
    )
    edge_ref = fixture.reference(edge)
    edge_got = solution.solve(edge)
    assert_numeric("edge-n1-mod7-full-mask", edge_got, edge_ref)
    record_check(
        "edge-n1-expected-readings",
        torch.equal(edge_got[0], torch.tensor([0.0, 0.0, 0.0]))
        and torch.allclose(edge_got[1], torch.tensor([-6.0, 0.0, 1.0], dtype=torch.float64))
        and torch.equal(edge_got[2], torch.zeros(3, dtype=torch.float64)),
        f"got={edge_got.tolist()} ref={edge_ref.tolist()}",
    )

    # ------------------------------------------------------------------
    # 4. 行重排：重排后直接对照“重排数据的参考”，并按 ID 映射回原序
    # ------------------------------------------------------------------
    log("\n-- 4. 批内行顺序变化不改变原 ID 结果 --")
    reorder_grid = [(a, b, s) for a in (0, 1) for b in (0, 1) for s in REVIEW_SEEDS]
    for (a, b, seed) in reorder_grid:
        data = grid_data[(a, b, seed)]
        r, c, z = data
        m = r.shape[0]
        perm_g = torch.Generator().manual_seed(1000 + a * 100 + b * 10 + seed)
        perm = torch.randperm(m, generator=perm_g)
        data_perm = (r[perm], c, z[perm])
        ref_perm = fixture.reference(data_perm)
        got_perm = solution.solve(data_perm)
        assert_numeric(f"reorder-ref[{a},{b},s{seed}]", got_perm, ref_perm)

        # 按 z 中的原始 ID 把重排输出映射回原始行序，与原批输出比较
        orig_got = solution.solve(data)
        orig_ids = ids_of(z)
        perm_ids = ids_of(z[perm])
        pos_by_id = {zid: i for i, zid in enumerate(orig_ids)}
        mapped = torch.empty_like(orig_got)
        for new_pos, zid in enumerate(perm_ids):
            mapped[pos_by_id[zid]] = got_perm[new_pos]
        map_err = float((mapped - orig_got).abs().max().item())
        record_check(
            f"reorder-id-map[{a},{b},s{seed}]",
            map_err <= TOL and torch.allclose(mapped, orig_got, atol=1e-12, rtol=1e-12),
            f"perm={perm.tolist()} max mapped-vs-original abs diff={map_err:.3e}",
        )

    # ------------------------------------------------------------------
    # 5. 子批拆分 / 乱序到达 / long_row 三行分开
    # ------------------------------------------------------------------
    log("\n-- 5. 子批拆分与超长行分开到达 --")
    for (a, b, seed) in [(0, 0, 13), (0, 1, 13), (1, 0, 13), (1, 1, 13), (1, 1, 97)]:
        data = grid_data[(a, b, seed)]
        r, c, z = data
        m = r.shape[0]
        full_ref = fixture.reference(data)
        # 固定 3 行一组拆子批（最后一组兜底），按原顺序拼回
        pieces = []
        for i0 in range(0, m, 3):
            idx = list(range(i0, min(m, i0 + 3)))
            pieces.append(solution.solve((r[idx], c, z[idx])))
        rebuilt = torch.cat(pieces, dim=0)
        assert_numeric(f"subbatch-rebuild[{a},{b},s{seed}]", rebuilt, full_ref)

    # 重负载批的子批乱序到达 + 按 ID 回配
    heavy = grid_data[(1, 1, 97)]
    hr, hc, hz = heavy
    hids = ids_of(hz)
    group_idx = [list(range(i, min(hr.shape[0], i + 4))) for i in range(0, hr.shape[0], 4)]
    order_g = torch.Generator().manual_seed(777)
    group_order = torch.randperm(len(group_idx), generator=order_g).tolist()
    mapped_heavy = torch.empty((hr.shape[0], 3), dtype=torch.float64)
    for gi in group_order:
        idx = group_idx[gi]
        out_g = solution.solve((hr[idx], hc, hz[idx]))
        for local, row_pos in enumerate(idx):
            zid = int(hz[row_pos].item())
            mapped_heavy[hids.index(zid)] = out_g[local]
    assert_numeric("subbatch-shuffled-id-map[1,1,97]", mapped_heavy, fixture.reference(heavy))

    # long_row：整批 + 三行分开（正序/逆序按 ID 装配）
    long_data = fixture.long_row()
    long_ref = fixture.reference(long_data)
    long_got = solution.solve(long_data)
    assert_numeric("long-row-16511-full", long_got, long_ref)

    lr, lc, lz = long_data
    separate = [solution.solve((lr[i:i + 1], lc, lz[i:i + 1])) for i in range(3)]
    sep_order = torch.cat([separate[0], separate[1], separate[2]], dim=0)
    assert_numeric("long-row-three-separate-in-order", sep_order, long_ref)

    reverse_map = torch.empty((3, 3), dtype=torch.float64)
    for i in (2, 1, 0):  # 逆序到达，按 z ID 7/12/17 放回
        out_i = solution.solve((lr[i:i + 1], lc, lz[i:i + 1]))
        zid = int(lz[i].item())
        target = {7: 0, 12: 1, 17: 2}[zid]
        reverse_map[target] = out_i[0]
    assert_numeric("long-row-separate-reverse-by-id", reverse_map, long_ref)

    # ------------------------------------------------------------------
    # 6. 确定性
    # ------------------------------------------------------------------
    log("\n-- 6. 确定性（同输入两次调用逐位一致）--")
    d_det = grid_data[(1, 1, 61)]
    d1 = solution.solve(d_det)
    d2 = solution.solve(d_det)
    record_check("deterministic-bitwise", torch.equal(d1, d2),
                 f"equal={torch.equal(d1, d2)}")

    # ------------------------------------------------------------------
    # 7. 资源：profiler 单算子 self_cpu_memory_usage ≤ 32768
    # ------------------------------------------------------------------
    log("\n-- 7. PyTorch CPU profiler 资源核验（阈值 32768B）--")
    mem_cases = [(f"grid[{a},{b},s{seed}]", grid_data[(a, b, seed)])
                 for a in (0, 1) for b in (0, 1) for seed in REVIEW_SEEDS]
    # 重排资源样本：r 与 z 必须用同一个排列同步重排（c 为共享位置表不变）。
    rp = torch.randperm(hr.shape[0], generator=torch.Generator().manual_seed(5))
    mem_cases += [
        ("long-row-16511", long_data),
        ("long-row-id7", (lr[0:1], lc, lz[0:1])),
        ("long-row-id12", (lr[1:2], lc, lz[1:2])),
        ("long-row-id17", (lr[2:3], lc, lz[2:3])),
        ("reorder[1,1,97]", (hr[rp], hc, hz[rp])),
        ("subbatch[1,1,97]/g0", (hr[0:4], hc, hz[0:4])),
    ]

    for name, data in mem_cases:
        check_memory_case(name, data, api="torch", repeats=1)

    # 另一条 profiler 读取路径（autograd.profiler）对最重两例交叉核验
    check_memory_case("grid[1,1,s97]", grid_data[(1, 1, 97)], api="autograd")
    check_memory_case("long-row-16511", long_data, api="autograd")

    # 对照证据：随题原始 fixture.reference 不做分块，其单算子读数远超预算
    # （与题库“出题校准”记录的 505232~515120 / 长行 396264 字节量级一致），
    # 用来证明 32768 字节门限是真实约束而非空设。该对照只记录、不参与
    # 本产物的通过判定。
    log("\n-- 7b. 原始 fixture.reference 资源对照（预期越界，仅作对照）--")
    for base_name, base_data in [("naive-grid[1,1,s97]", grid_data[(1, 1, 97)]),
                                 ("naive-long-row-16511", long_data)]:
        try:
            fixture.reference(base_data)  # 预热
            with torch.profiler.profile(
                activities=[torch.profiler.ProfilerActivity.CPU], profile_memory=True
            ) as prof:
                fixture.reference(base_data)
            base_ops = [
                e for e in prof.events()
                if e.device_type == torch.autograd.DeviceType.CPU
                and not e.name.startswith("[") and not e.name.startswith("ProfilerStep")
            ]
            base_worst = max(int(e.self_cpu_memory_usage) for e in base_ops)
            base_top = sorted(((e.name, int(e.self_cpu_memory_usage)) for e in base_ops),
                              key=lambda x: x[1], reverse=True)[:3]
            REPORT["baseline_memory"].append(
                {"case": base_name, "max_self_cpu_memory_usage": base_worst, "top": base_top})
            record_check(
                f"baseline-naive-exceeds-budget[{base_name}]",
                base_worst > MEM_LIMIT,
                f"fixture.reference max self={base_worst}B (> {MEM_LIMIT}B); top={base_top}",
            )
        except Exception as exc:
            record_check(f"baseline-naive[{base_name}]", False, f"profiler raised {exc!r}")

    # 显式说明：数值张量运算全部在 CPU 上、只经过 PyTorch 算子
    record_check(
        "cpu-only-tensor-ops",
        all(t.device.type == "cpu" for t in [sample_got] + [long_got])
        and str(torch.__version__).startswith("2.2."),
        f"output devices={sample_got.device},{long_got.device}; torch={torch.__version__}",
    )

    # ------------------------------------------------------------------
    # 汇总与报告落盘
    # ------------------------------------------------------------------
    elapsed = time.time() - t_start
    total = len(REPORT["checks"])
    passed = sum(1 for c in REPORT["checks"] if c["ok"])
    REPORT["finished_at"] = time.strftime("%Y-%m-%dT%H:%M:%S")
    REPORT["elapsed_seconds"] = round(elapsed, 2)
    REPORT["total_checks"] = total
    REPORT["passed_checks"] = passed
    REPORT["failed_checks"] = total - passed
    REPORT["overall_pass"] = passed == total

    (HERE / "test_report.json").write_text(
        json.dumps(REPORT, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    log("\n" + "=" * 78)
    log(f"CHECKS {passed}/{total} passed; elapsed {elapsed:.1f}s")
    mem_max = max((m.get("max_self_cpu_memory_usage", 0) for m in REPORT["memory"]), default=0)
    base_max = max((m.get("max_self_cpu_memory_usage", 0) for m in REPORT["baseline_memory"]), default=0)
    log(f"RESOURCE solution max self_cpu_memory_usage = {mem_max}B (limit {MEM_LIMIT}B)")
    if base_max:
        log(f"RESOURCE naive fixture.reference max (contrast) = {base_max}B")
    if REPORT["overall_pass"]:
        log("RUN_TESTS_RESULT: PASS")
    else:
        log("RUN_TESTS_RESULT: FAIL")
        for f in REPORT["failures"]:
            log("  FAILURE: " + f)
    log(f"report -> {HERE / 'test_report.json'}")
    log(f"log    -> {HERE / 'test_run.log'}")
    log("=" * 78)
    _LOG_TEE.flush()
    return 0 if REPORT["overall_pass"] else 1


if __name__ == "__main__":
    try:
        exit_code = run()
    except Exception:
        traceback.print_exc()
        try:
            REPORT["overall_pass"] = False
            REPORT["failures"].append("uncaught exception:\n" + traceback.format_exc())
            (HERE / "test_report.json").write_text(
                json.dumps(REPORT, ensure_ascii=False, indent=2), encoding="utf-8"
            )
        except Exception:
            pass
        exit_code = 1
    finally:
        _LOG_TEE.close()
    sys.exit(exit_code)
