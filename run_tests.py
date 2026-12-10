"""AI-001 本地验收入口（本题公开契约的可执行核验）。

运行方式（与平台 verification 命令一致，使用指定解释器、单线程）::

    /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python run_tests.py

核验内容（对应 question.json 的“验收条件”）：

数值（binary64）
  * make(A,B,seed) 四种组合，种子覆盖题集说明的复核种子 13/61/97，
    并追加 0/7/42/99/12345 等种子；
  * long_row（3 行 × 16511 列，ID=[7,12,17]）；
  * 每个分数与 fixture.reference 逐项比较，绝对误差、相对误差阈值各 1e-9，
    同时记录二者之和；
  * ID（z 原值）、位置（与输入行序对齐）、有效标志（bool 全 True）完全一致；
  * 随题样例 make(False,False,13) 共 5 项，前四项与 question.json 公布值核对。

重排 / 子批 / 分开到达
  * 固定随机置换整批行序，按 ID 回配且位置对照置换后的参考；
  * 把置换后的行切成多个子批（含单行子批）分别推理，ID 保留；
  * long_row 的三行以三个独立 (1,16511) 调用到达，逐行核对。

资源
  * 输入全部先构造好；profiler 只包裹 solution.solve 调用（参考实现等
    对照计算在 profiler 区外）；
  * torch.profiler.profile(activities=[CPU], profile_memory=True) 下，
    取所有 aten 算子事件的正向 self_cpu_memory_usage 最大值，断言
    <= 32768 字节；同时记录含 [memory] 事件在内的全局峰值与最耗算子；
  * 另对未分块的 fixture.reference(make(True,True,13)) 做一次 profiler
    读数，确认计量口径能抓到 ~505232 字节的越界分配（计量器有牙齿）。

全部通过退出码 0，并把逐用例读数写入 test_results.json；任一断言失败
退出码 1。
"""

from __future__ import annotations

import json
import os
import sys
import time
import traceback

import torch
from torch.profiler import ProfilerActivity, profile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

# 环境要求单线程；fixture 导入时也会设置，这里显式再设一次。
torch.set_num_threads(1)

import fixture  # noqa: E402
from fixture import long_row, make, reference  # noqa: E402
import solution  # noqa: E402
from solution import BUDGET_BYTES, solve  # noqa: E402

ABS_TOL = 1e-9
REL_TOL = 1e-9

# 题集使用说明：种子 13 用于公开小例，61、97 列入复核。
CORE_SEEDS = [13, 61, 97]
EXTRA_SEEDS = [0, 7, 42, 99, 12345]
ALL_SEEDS = CORE_SEEDS + EXTRA_SEEDS


# --------------------------------------------------------------------------- #
# 资源计量
# --------------------------------------------------------------------------- #
def measure_inference(fn):
    """在 CPU profiler 下执行一次推理，返回 (结果, 峰值, 全事件峰值, 最耗算子)。

    计量口径与验收条件字面一致：单个算子事件的
    ``self_cpu_memory_usage``（profile_memory=True 时才会填充）。
    """
    with profile(activities=[ProfilerActivity.CPU], profile_memory=True) as prof:
        result = fn()

    op_events = []
    all_peak = 0
    for evt in prof.events():
        v = evt.self_cpu_memory_usage
        if v is None:
            continue
        if v > all_peak:
            all_peak = int(v)
        if evt.name.startswith("aten::") and v > 0:
            op_events.append((int(v), evt.name))

    op_events.sort(reverse=True)
    peak_op = op_events[0][0] if op_events else 0
    worst = [{"op": name, "self_cpu_memory_usage": v} for v, name in op_events[:6]]
    return result, peak_op, max(all_peak, peak_op), worst


# --------------------------------------------------------------------------- #
# 数值 / 结构核对
# --------------------------------------------------------------------------- #
def errors_against(got_scores: torch.Tensor, expected: torch.Tensor):
    """返回 (max_abs, max_rel, max_sum, 逐项明细)。"""
    got = got_scores.detach().double().reshape(-1)
    exp = expected.detach().double().reshape(-1)
    if got.shape != exp.shape:
        raise AssertionError(f"分数形状不一致: got {tuple(got.shape)} vs expected {tuple(exp.shape)}")
    max_abs = 0.0
    max_rel = 0.0
    max_sum = 0.0
    details = []
    for k in range(got.numel()):
        g = float(got[k])
        e = float(exp[k])
        abs_err = abs(g - e)
        rel_err = abs_err / abs(e) if e != 0.0 else abs_err
        sum_err = abs_err + rel_err
        max_abs = max(max_abs, abs_err)
        max_rel = max(max_rel, rel_err)
        max_sum = max(max_sum, sum_err)
        details.append((k, g, e, abs_err, rel_err))
    return max_abs, max_rel, max_sum, details


def assert_numeric_contract(res, expected, label, record):
    assert isinstance(res, solution.BatchResult), f"{label}: 返回类型不是 BatchResult"
    m = int(expected.numel())
    assert res.scores.dtype == torch.float64, f"{label}: scores dtype={res.scores.dtype}"
    assert tuple(res.scores.shape) == (m,), f"{label}: scores shape={tuple(res.scores.shape)} m={m}"
    assert res.valid.dtype == torch.bool, f"{label}: valid dtype={res.valid.dtype}"
    assert tuple(res.valid.shape) == (m,), f"{label}: valid shape={tuple(res.valid.shape)}"
    assert bool(res.valid.all()), f"{label}: 存在无效标志 False"
    assert len(res.ids) == m, f"{label}: ids 数量 {len(res.ids)} != {m}"

    max_abs, max_rel, max_sum, details = errors_against(res.scores, expected)
    bad = [d for d in details if d[3] > ABS_TOL or d[4] > REL_TOL]
    assert not bad, (
        f"{label}: 数值超差 {len(bad)}/{m}，首项 {bad[0] if bad else None}；"
        f"max_abs={max_abs:.3e} max_rel={max_rel:.3e}"
    )
    record["max_abs_err"] = max_abs
    record["max_rel_err"] = max_rel
    record["max_err_sum"] = max_sum
    record["items"] = m
    return details


def check_ids_exact(res, z, label):
    expected_ids = [int(v) for v in torch.as_tensor(z).reshape(-1).tolist()]
    assert res.ids == expected_ids, f"{label}: ID 不一致 got={res.ids} expected={expected_ids}"
    return expected_ids


def run_measured_case(name, data, expected, record, warmup=False):
    """构造/对照已在区外完成；这里只 profile 被测 solve 并做全部断言。"""
    r, c, z = data
    m = int(r.shape[0])
    n = int(c.shape[1]) if c.dim() == 2 else int(c.shape[0])
    record.update({"name": name, "m": m, "n": n})

    if warmup:
        _ = solve(data)  # 全局内核预热，不计入读数

    t0 = time.perf_counter()
    res, peak_op, peak_all, worst = measure_inference(lambda: solve(data))
    record["duration_seconds"] = round(time.perf_counter() - t0, 4)
    record["peak_op_self_cpu_bytes"] = peak_op
    record["peak_all_self_cpu_bytes"] = peak_all
    record["worst_ops"] = worst

    check_ids_exact(res, z, name)
    assert_numeric_contract(res, expected, name, record)

    assert peak_op <= BUDGET_BYTES, (
        f"{name}: 单算子 self_cpu_memory_usage 峰值 {peak_op} > {BUDGET_BYTES}；"
        f"最耗算子 {worst[:3]}"
    )
    assert peak_all <= BUDGET_BYTES, (
        f"{name}: 含 memory 事件全局峰值 {peak_all} > {BUDGET_BYTES}"
    )
    record["ok"] = True
    print(
        f"  [PASS] {name:<38} m={m:>3} n={n:>5} items={record['items']:>3} "
        f"max|d|={record['max_abs_err']:.2e} maxRel={record['max_rel_err']:.2e} "
        f"peakOp={peak_op:>6}B peakAll={peak_all:>6}B ({record['duration_seconds']}s)"
    )
    return res


# --------------------------------------------------------------------------- #
# 各覆盖组
# --------------------------------------------------------------------------- #
def test_public_sample(records):
    print("== 随题样例 make(False,False,13) ==")
    here = HERE
    with open(os.path.join(here, "question.json"), encoding="utf-8") as f:
        question = json.load(f)
    sample = question["随题样例"]

    data = make(False, False, 13)
    expected = reference(data)
    rec = {"group": "sample"}
    res = run_measured_case("sample-make(0,0,13)", data, expected, rec, warmup=True)
    records.append(rec)

    got5 = res.scores.tolist()
    assert len(got5) == sample["结果总项数"] == 5, "样例结果总项数应为 5"
    for k, pub in enumerate(sample["前四项"]):
        err = abs(got5[k] - pub)
        assert err <= ABS_TOL, f"样例第 {k} 项 {got5[k]} 与公布值 {pub} 误差 {err}"
    print(f"  [PASS] 随题样例 5 项；前四项与 question.json 公布值逐项核对 "
          f"（最大差 {max(abs(got5[k]-v) for k, v in enumerate(sample['前四项'])):.2e}）")
    return res


def test_four_combos(records):
    print("== make(A,B,seed) 四种组合（核心种子 13/61/97 + 追加种子） ==")
    for a in (False, True):
        for b in (False, True):
            for seed in ALL_SEEDS:
                name = f"make(A={int(a)},B={int(b)},seed={seed})"
                data = make(a, b, seed)
                expected = reference(data)  # 参考对照在 profiler 区外
                rec = {"group": "make"}
                # 核心种子做完整资源计量；追加种子同样计量（实现与规模无关地分块）。
                run_measured_case(name, data, expected, rec)
                records.append(rec)


def test_permutation_and_subbatches(records):
    print("== 任意重排 + 子批保留原 ID（基于 make(1,1,13)） ==")
    data = make(True, True, 13)
    r, c, z = data
    m = int(r.shape[0])
    expected_full = reference(data)
    id_by_row = [int(v) for v in z.reshape(-1).tolist()]
    expected_by_id = {id_by_row[i]: float(expected_full[i]) for i in range(m)}

    gen = torch.Generator().manual_seed(20261211)
    perm = torch.randperm(m, generator=gen)
    perm_list = [int(v) for v in perm.tolist()]

    # --- 整批重排：输入构造（含高级索引拷贝）在 profiler 区外 ---
    rp = r[perm]
    zp = z[perm]
    data_p = (rp, c, zp)
    expected_p = expected_full[perm]  # 置换后行序对应的参考分数
    rec = {"group": "permute"}
    res_p = run_measured_case("permuted-full-make(1,1,13)", data_p, expected_p, rec)
    records.append(rec)

    # 按 ID 回配必须与原始逐条参考一致（与位置对照互为独立校验）。
    by_id = res_p.as_dict()
    assert set(by_id.keys()) == set(expected_by_id.keys()), "重排后 ID 集合不一致"
    id_err = 0.0
    for pid, score in by_id.items():
        id_err = max(id_err, abs(score - expected_by_id[pid]))
        assert abs(score - expected_by_id[pid]) <= ABS_TOL and (
            abs(score - expected_by_id[pid]) / abs(expected_by_id[pid]) <= REL_TOL
        ), f"按 ID 回配失败 id={pid}"
    print(f"  [PASS] 重排整批 {m} 行按 ID 回配，最大绝对差 {id_err:.2e}；"
          f"ID 顺序 {res_p.ids[:8]}... 与置换一致")

    # 再做一次逆序整批，覆盖“任意重排”的另一种确定排列。
    rev = torch.tensor(list(range(m - 1, -1, -1)), dtype=torch.long)
    data_rev = (r[rev], c, z[rev])
    expected_rev = expected_full[rev]
    rec2 = {"group": "permute-reverse"}
    res_rev = run_measured_case("reversed-full-make(1,1,13)", data_rev, expected_rev, rec2)
    records.append(rec2)
    assert res_rev.ids == [id_by_row[i] for i in range(m - 1, -1, -1)]

    # --- 子批 A：在“置换后批次”的位置轴上切分（置换位置对应任意原始行），
    #     每个子批独立推理；切片构造在 profiler 区外完成 ---
    pos_ranges = [(0, 1), (1, 8), (8, 30), (30, 60), (60, m)]
    total_sub_items = 0
    worst_sub_peak = 0
    gi = 0
    for lo, hi in pos_ranges:
        if lo >= m:
            continue
        hi = min(hi, m)
        size = hi - lo
        sub_data = (rp[lo:hi], c, zp[lo:hi])  # 置换批次上的行切片
        sub_expected = expected_p[lo:hi]
        rec_s = {"group": "subbatch-perm", "group_index": gi, "group_size": size}
        res_s = run_measured_case(
            f"subbatch-perm-{gi:02d}-pos{lo}:{hi}-size{size:03d}",
            sub_data, sub_expected, rec_s,
        )
        records.append(rec_s)
        total_sub_items += size
        worst_sub_peak = max(worst_sub_peak, rec_s["peak_op_self_cpu_bytes"])
        for k in range(size):
            pid = res_s.ids[k]
            # 子批位置 k 上的 ID 必须等于置换后 z 的原值 perm[lo+k]
            assert pid == perm_list[lo + k] == int(zp[lo + k, 0]), \
                f"子批保留的原 ID 错误: got {pid}, expect {perm_list[lo + k]}"
            assert abs(res_s.scores[k].item() - expected_by_id[pid]) <= ABS_TOL
        gi += 1

    # --- 子批 B：直接从原始批次挑出非连续行子集（最自然的子批/ID 保留形态） ---
    subset_idx = torch.tensor([5, 0, 40, 12, 88][: min(5, m)], dtype=torch.long)
    subset_idx = subset_idx[subset_idx < m]
    sub_data0 = (r[subset_idx], c, z[subset_idx])
    sub_expected0 = expected_full[subset_idx]
    rec_b = {"group": "subbatch-original-subset", "group_size": int(subset_idx.numel())}
    res_b = run_measured_case(
        "subbatch-original-noncontiguous-5rows", sub_data0, sub_expected0, rec_b
    )
    records.append(rec_b)
    for k, orig_row in enumerate(int(v) for v in subset_idx.tolist()):
        pid = res_b.ids[k]
        assert pid == id_by_row[orig_row], "原始子集子批的 ID 未保留"
        assert abs(res_b.scores[k].item() - expected_full[orig_row]) <= ABS_TOL
    total_sub_items += int(subset_idx.numel())
    worst_sub_peak = max(worst_sub_peak, rec_b["peak_op_self_cpu_bytes"])

    print(f"  [PASS] {gi} 个置换位置子批 + 1 个原始非连续子集，共 {total_sub_items} 行次，"
          f"全部保留原 ID 并逐项相符；子批最高单算子峰值 {worst_sub_peak}B")


def test_long_row(records):
    print("== long_row：3 x 16511 超宽 + 三行分开到达 ==")
    data = long_row(103)
    r, c, z = data
    expected = reference(data)
    assert tuple(r.shape) == (3, 16511)
    assert [int(v) for v in z.reshape(-1)] == [7, 12, 17]

    rec = {"group": "long_row"}
    res = run_measured_case("long_row-full-3x16511", data, expected, rec)
    records.append(rec)
    long_peak = rec["peak_op_self_cpu_bytes"]
    assert long_peak <= BUDGET_BYTES

    # 三行分开到达：每次只送一条 (1,16511) 行与共享全宽 c、单个 z ID。
    sep_scores = {}
    for i in range(3):
        one = (r[i : i + 1, :], c, z[i : i + 1, :])
        rec_i = {"group": "long_row_separate", "row": i, "id": int(z[i, 0])}
        res_i = run_measured_case(
            f"long_row-separate-row{i}-id{int(z[i, 0])}", one, expected[i : i + 1], rec_i
        )
        records.append(rec_i)
        pid = res_i.ids[0]
        sep_scores[pid] = res_i.scores[0].item()
        # 与整批中同 ID 的结果一致
        full_by_id = res.as_dict()
        assert abs(sep_scores[pid] - full_by_id[pid]) <= 1e-12, (
            f"分行到达 id={pid} 与整批结果不一致"
        )
    print(f"  [PASS] long_row 整批峰值 {long_peak}B；三行分开到达读数见上，"
          f"ID->分数 { {k: round(v, 6) for k, v in sep_scores.items()} }")


def test_extra_ultra_wide(records):
    print("== 追加边界探针：任意超宽/任意 ID（公开覆盖之外的稳健性检查） ==")
    g = torch.Generator().manual_seed(777)
    # 单路 50000 列，ID 为非常规大整数
    r1 = torch.randn(1, 50000, generator=g, dtype=torch.float64)
    c1 = torch.arange(50000, dtype=torch.int64)[None, :]
    z1 = torch.tensor([[424242]])
    d1 = (r1, c1, z1)
    e1 = reference(d1)
    rec1 = {"group": "extra-wide-1x50000"}
    res1 = run_measured_case("extra-wide-1x50000-id424242", d1, e1, rec1)
    records.append(rec1)
    assert res1.ids == [424242]

    # 两行 30000 列，负 ID 与大 ID 混合
    r2 = torch.randn(2, 30000, generator=g, dtype=torch.float64)
    c2 = torch.arange(30000, dtype=torch.int64)[None, :]
    z2 = torch.tensor([[-3], [100200]])
    d2 = (r2, c2, z2)
    e2 = reference(d2)
    rec2 = {"group": "extra-wide-2x30000"}
    res2 = run_measured_case("extra-wide-2x30000-ids", d2, e2, rec2)
    records.append(rec2)
    assert res2.ids == [-3, 100200]


def test_meter_has_teeth(records):
    print("== 计量器自检：未分块参考实现必须被抓到越界 ==")
    data = make(True, True, 13)
    # 参考结果已在其它用例计算过；这里仅在 profiler 下跑朴素实现取资源读数。
    with profile(activities=[ProfilerActivity.CPU], profile_memory=True) as prof:
        fixture.reference(data)
    peak = 0
    worst = None
    for evt in prof.events():
        v = evt.self_cpu_memory_usage
        if evt.name.startswith("aten::") and v and v > peak:
            peak = int(v)
            worst = (evt.name, int(v))
    print(f"  [INFO] 朴素 reference(make(1,1,13)) 单算子峰值 self_cpu_memory_usage "
          f"= {peak}B（最耗 {worst}），对照预算 {BUDGET_BYTES}B")
    assert peak > BUDGET_BYTES, "计量器未能观测到朴素实现的越界分配，计量口径可疑"
    assert peak >= 500_000, f"朴素峰值 {peak} 与出题校准 505232~515120 字节不符"
    records.append({
        "group": "meter-sanity-naive",
        "name": "naive-reference-make(1,1,13)",
        "peak_op_self_cpu_bytes": peak,
        "worst_ops": [{"op": worst[0], "self_cpu_memory_usage": worst[1]}] if worst else [],
        "ok": True,
        "note": "证明 profiler 口径能抓到整批大分配；该调用是测试侧对照，不是被测 solution",
    })


def main():
    started = time.strftime("%Y-%m-%d %H:%M:%S")
    t_start = time.perf_counter()
    print("=" * 92)
    print(f"AI-001 run_tests  启动 {started}")
    print(f"python {sys.version.split()[0]} | torch {torch.__version__} | "
          f"threads={torch.get_num_threads()} | budget={BUDGET_BYTES}B")
    print(f"cwd={os.getcwd()}  script={os.path.abspath(__file__)}")
    print("=" * 92)

    records = []
    failures = []
    try:
        test_public_sample(records)
        test_four_combos(records)
        test_permutation_and_subbatches(records)
        test_long_row(records)
        test_extra_ultra_wide(records)
        test_meter_has_teeth(records)
    except Exception:  # noqa: BLE001 - 汇总后写报告并以非零退出
        failures.append(traceback.format_exc())
        print("\n!!!!! 验收断言/运行失败 !!!!!")
        print(failures[-1])

    # 汇总资源与误差读数
    solution_cases = [r for r in records if r.get("group") != "meter-sanity-naive"]
    worst_mem = max((r.get("peak_op_self_cpu_bytes", 0) for r in solution_cases), default=0)
    worst_all = max((r.get("peak_all_self_cpu_bytes", 0) for r in solution_cases), default=0)
    worst_abs = max((r.get("max_abs_err", 0.0) for r in solution_cases), default=0.0)
    worst_rel = max((r.get("max_rel_err", 0.0) for r in solution_cases), default=0.0)
    total_items = sum(r.get("items", 0) for r in solution_cases)
    n_cases = len(solution_cases)

    report = {
        "task_id": "AI-001",
        "title": "极窄高斯成分混在同一批时的似然读数",
        "started_at": started,
        "duration_seconds": round(time.perf_counter() - t_start, 2),
        "python": sys.version.split()[0],
        "torch": torch.__version__,
        "threads": torch.get_num_threads(),
        "platform": sys.platform,
        "budget_bytes": BUDGET_BYTES,
        "tolerances": {"abs": ABS_TOL, "rel": REL_TOL},
        "coverage": {
            "make_combos": [[int(a), int(b), s] for a in (False, True) for b in (False, True) for s in ALL_SEEDS],
            "long_row_seed": 103,
            "permute_seed": 20261211,
            "extra_wide": [[1, 50000, 424242], [2, 30000, [-3, 100200]]],
            "n_profiled_solution_calls": n_cases,
            "total_score_items_compared": total_items,
        },
        "worst_solution_peak_op_self_cpu_bytes": worst_mem,
        "worst_solution_peak_all_self_cpu_bytes": worst_all,
        "worst_max_abs_err": worst_abs,
        "worst_max_rel_err": worst_rel,
        "all_passed": not failures,
        "failures": failures,
        "cases": records,
    }
    out_json = os.path.join(HERE, "test_results.json")
    with open(out_json, "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)

    print("=" * 92)
    print(f"覆盖：{n_cases} 次被测量的 solution 调用，累计逐项分数对照 {total_items} 项"
          f"（含重排/子批/分行/追加探针的重复覆盖）")
    print(f"数值：所有项 max_abs_err 峰值={worst_abs:.3e} (<= {ABS_TOL:g})，"
          f"max_rel_err 峰值={worst_rel:.3e} (<= {REL_TOL:g})")
    print(f"资源：solution 单算子 self_cpu_memory_usage 全局峰值={worst_mem}B "
          f"(含 memory 事件 {worst_all}B)，上限 {BUDGET_BYTES}B，"
          f"余量 {BUDGET_BYTES - worst_mem}B")
    print(f"明细已写入 {out_json}")
    if failures:
        print("结果：FAIL")
        return 1
    print("结果：PASS —— 数值、ID/位置/有效标志、重排/子批/分行覆盖与 32768 字节资源契约全部满足。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
