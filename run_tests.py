#!/usr/bin/env python3
"""AI-002《累计概率刚过线的那一个词是谁》本地测试入口。

用题设指定的解释器运行：

    /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python run_tests.py

本入口同时是本题验收命令（config.json verification.commands.test）。
它核对 question.json 公开的全部约定：

  A. 随题样例：make(False, False, 13) 共 5 项，前四项与 question.json
     公布值一致（ID 严格相等；质量按 1e-9 数值准则）。
  B. 输入覆盖 make(A,B,seed) 的四种组合，对 27 个种子（0..20 连续 +
     若干边界/大种子）逐项对照 fixture.reference：binary64 质量的绝对
     误差、相对误差均 <= 1e-9，并记录“二者之和”的最大值；末位词 ID
     逐行完全一致。
  C. 位置(rank/cut)与有效标志：solution.solve_detailed 给出的稳定排序
     位置与按 reference 同口径独立复算的 cut 完全一致，valid 全为 True。
  D. 重排、子批、超长词表三行分开到达：以 z 中的行 ID 为键核对结果
     不串行走；long_row(seed=103) 三行 z=7,12,17 分别到达均正确。
  E. 构造性同分/越界探针：直接指定量化后的整数分数，构造大片同分项、
     越线点落在同分块内部、超过 long_row 的 20000 列等边界，仍与
     reference 完全一致。
  F. 资源闸门：输入先构造，在 torch.profiler(CPU, profile_memory=True)
     区间内只调用 solution.solve；扫描全部算子事件的正向
     self_cpu_memory_usage，最大值必须 <= 57344 字节。覆盖样例、四种
     组合(seed=13)、long_row 整批与三行单独到达、全同分超长表。

运行结束打印实际读数与覆盖统计；任何断言失败以非零码退出。
"""

import json
import os
import platform
import sys
import time

import torch

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import fixture  # 随题原始基线，保持原样
import solution

torch.set_num_threads(1)

TOL = 1e-9
MEM_BUDGET = 57344
SEEDS = list(range(0, 21)) + [42, 99, 103, 12345, 20261211, 20261212]

FAILURES = []
STATS = {"numeric_rows": 0, "id_checks": 0, "mem_cases": 0}
MEM_READINGS = []


def check(condition, label, detail=""):
    if condition:
        print(f"  [PASS] {label}")
    else:
        print(f"  [FAIL] {label} {detail}")
        FAILURES.append(f"{label} {detail}")
    return condition


def numeric_compare(got, exp, label):
    """按 question.json 数值口径逐项核对，返回 (max_abs, max_rel, max_sum)。

    每行 ID 严格相等、质量满足 abs/rel/sum 闸门；任何一行失败都记入
    FAILURES 并打印具体数值（成功行不刷屏，覆盖行数由 STATS 汇总）。
    """
    assert got.shape == exp.shape, f"{label}: shape {got.shape} != {exp.shape}"
    max_abs = max_rel = max_sum = 0.0
    id_mismatch = 0
    mass_bad = 0
    for i in range(exp.shape[0]):
        e_id_f = float(exp[i, 0].item())
        g_id_f = float(got[i, 0].item())
        e_id = int(e_id_f)
        g_id = int(round(g_id_f))
        STATS["id_checks"] += 1
        if g_id != e_id or g_id_f != e_id_f:
            id_mismatch += 1
            check(False, f"{label} row {i} 末位词ID",
                  f"got {g_id_f!r} (int {g_id}) expected {e_id_f!r} (int {e_id})")

        em = float(exp[i, 1].item())
        gm = float(got[i, 1].item())
        abs_err = abs(gm - em)
        rel_err = abs_err / abs(em) if em != 0.0 else abs_err
        sum_err = abs_err + rel_err
        max_abs = max(max_abs, abs_err)
        max_rel = max(max_rel, rel_err)
        max_sum = max(max_sum, sum_err)
        STATS["numeric_rows"] += 1
        if not (abs_err <= TOL and rel_err <= TOL and sum_err <= TOL):
            mass_bad += 1
            check(False, f"{label} row {i} 质量",
                  f"got={gm!r} exp={em!r} abs={abs_err:.3e} rel={rel_err:.3e} sum={sum_err:.3e}")
    check(id_mismatch == 0, f"{label} 全部 {exp.shape[0]} 行末位词ID严格一致",
          f"id_mismatch={id_mismatch}")
    check(mass_bad == 0, f"{label} 全部 {exp.shape[0]} 行质量满足 1e-9 口径",
          f"mass_bad={mass_bad}")
    print(f"  [{label}] rows={exp.shape[0]} max_abs={max_abs:.3e} "
          f"max_rel={max_rel:.3e} max(abs+rel)={max_sum:.3e} (闸门 {TOL:g})")
    return max_abs, max_rel, max_sum


def reference_cuts(data):
    """与 fixture.reference 同口径独立复算 cut / 排序索引（测试侧预言机）。"""
    r, c, z = data
    p = (r.mul(1.5).round() + z % 3 * 200).softmax(1)
    v, k = torch.sort(p, descending=True, stable=True)
    cut = (v.cumsum(1) < 0.83).sum(1).clamp(max=r.shape[1] - 1)
    return cut, k, v


def profile_max_self(fn, repeats=1):
    """在 CPU profiler(profile_memory=True) 区间内调用 fn，返回
    (最大单事件 self_cpu_memory_usage, 最差事件名, 全部事件 top 列表)。"""
    worst = (-1, None)
    top_events = []
    last_out = None
    for _ in range(repeats):
        with torch.profiler.profile(
            activities=[torch.profiler.ProfilerActivity.CPU],
            profile_memory=True,
        ) as prof:
            last_out = fn()
        for e in prof.events():
            s = int(getattr(e, "self_cpu_memory_usage", 0) or 0)
            if s > worst[0]:
                worst = (s, e.name)
            top_events.append((s, e.name))
    top_events.sort(reverse=True)
    return worst[0], worst[1], top_events[:6], last_out


def mem_gate(tag, data, profiled_fn=None, repeats=1):
    """输入已先构造；warmup 在 profiler 外；区间内只跑求解算子。"""
    if profiled_fn is None:
        profiled_fn = lambda: solution.solve(data)  # noqa: E731
    warm = profiled_fn()  # 预热（一次性内核/分配器初始化，不计入被测区间）
    del warm
    mx, name, top, out = profile_max_self(profiled_fn, repeats=repeats)
    STATS["mem_cases"] += 1
    MEM_READINGS.append((tag, mx, name))
    ok = mx <= MEM_BUDGET
    check(ok, f"资源闸门 {tag}",
          f"max self_cpu_memory_usage={mx} B at {name} > {MEM_BUDGET}")
    print(f"  [MEM] {tag:34s} max_self={mx:>7d} B  worst={name}  "
          f"budget={MEM_BUDGET}  {'PASS' if ok else 'FAIL'}")
    for s, nm in top[:4]:
        print(f"        top event self={s:>7d} B  {nm}")
    return out, mx


# ---------------------------------------------------------------------------
def section_sample():
    print("\n=== A. 随题样例 question.json ===")
    with open(os.path.join(HERE, "question.json"), encoding="utf-8") as f:
        question = json.load(f)
    sample = question["随题样例"]
    data = fixture.make(False, False, 13)
    got = solution.solve(data)
    exp = fixture.reference(data)
    got_list = got.tolist()

    check(len(got_list) == sample["结果总项数"],
         f"样例结果总项数={len(got_list)} (公布 {sample['结果总项数']})")
    pub = sample["前四项"]
    id_ok = all(int(got_list[i][0]) == int(pub[i][0]) for i in range(4))
    check(id_ok, "样例前四项末位词ID与公布值完全一致",
          f"got ids={[r[0] for r in got_list[:4]]} pub ids={[p[0] for p in pub]}")
    mass_ok = True
    for i, pair in enumerate(pub):
        gm = got_list[i][1]
        em = float(pair[1])
        ae = abs(gm - em)
        re = ae / abs(em)
        if not (ae <= TOL and re <= TOL):
            mass_ok = False
            print(f"    sample mass row {i}: got={gm!r} pub={em!r} "
                  f"abs={ae:.3e} rel={re:.3e}")
    check(mass_ok, "样例前四项质量满足 abs/rel <= 1e-9")
    print("  公布前四项:", pub)
    print("  实测前四项:", [[got_list[i][0], got_list[i][1]] for i in range(4)])
    numeric_compare(got, exp, "样例 make(False,False,13) 全 5 行 vs reference")


def section_combos():
    print("\n=== B. make(A,B,seed) 四种组合 x %d 种子 数值/ID 对照 ===" % len(SEEDS))
    for a in (False, True):
        for b in (False, True):
            for seed in SEEDS:
                data = fixture.make(a, b, seed)
                exp = fixture.reference(data)
                got = solution.solve(data)
                label = f"A={int(a)} B={int(b)} seed={seed}"
                numeric_compare(got, exp, label)
                # 位置与有效标志（详细接口）
                got_d, recs = solution.solve_detailed(data)
                cuts, k, _v = reference_cuts(data)
                pos_ok = all(
                    recs[i]["rank"] == int(cuts[i].item())
                    and recs[i]["col"] == int(k[i, cuts[i]].item())
                    and recs[i]["valid"] is True
                    and recs[i]["row_id"] == int(data[2].reshape(-1)[i].item())
                    for i in range(data[0].shape[0])
                )
                check(pos_ok, f"位置/标志/行ID {label}",
                      f"recs={[(r['row_id'], r['col'], r['rank'], r['valid']) for r in recs]}")


def section_arrival():
    print("\n=== C. long_row：整批 / 三行分开到达 / 重排 / 子批，保留 z 行 ID ===")
    lr = fixture.long_row(103)
    r, c, z = lr
    check(z.reshape(-1).tolist() == [7, 12, 17],
          "long_row z 行 ID 为 [7,12,17]", f"z={z.reshape(-1).tolist()}")

    exp_full = fixture.reference(lr)
    got_full, recs_full = solution.solve_detailed(lr)
    numeric_compare(got_full, exp_full, "long_row 整批 3x16511")
    cuts, k, _v = reference_cuts(lr)
    check(
        all(
            recs_full[i]["row_id"] == int(z[i].item())
            and recs_full[i]["rank"] == int(cuts[i].item())
            and recs_full[i]["col"] == int(k[i, cuts[i]].item())
            and recs_full[i]["valid"]
            for i in range(3)
        ),
        "long_row 整批 rank/col/valid/row_id 全部对齐",
        f"recs={recs_full}",
    )
    ref_by_z = {int(z[i].item()): exp_full[i] for i in range(3)}

    # 三行分开到达：每行单独一次算子调用
    for i in range(3):
        row_data = (r[i:i + 1], c, z[i:i + 1])
        exp_row = fixture.reference(row_data)
        got_row, rec_row = solution.solve_detailed(row_data)
        numeric_compare(got_row, exp_row, f"long_row 第{i}行单独到达 z={int(z[i].item())}")
        rid = rec_row[0]["row_id"]
        check(rid == int(z[i].item()), f"分行到达保留原行ID z={rid}")
        # 与整批参考中同一 z 行逐项一致
        same = (
            int(got_row[0, 0].item()) == int(ref_by_z[rid][0].item())
            and abs(float(got_row[0, 1].item()) - float(ref_by_z[rid][1].item())) <= TOL
        )
        check(same, f"分行结果与整批同 z={rid} 参考一致")

    # 行重排（重排构造在被测区间外完成），结果按新行序返回但可按 z 回配
    perm = torch.tensor([2, 0, 1], dtype=torch.long)
    rp = r[perm]
    zp = z[perm]
    perm_data = (rp, c, zp)
    exp_perm = fixture.reference(perm_data)
    got_perm, recs_perm = solution.solve_detailed(perm_data)
    numeric_compare(got_perm, exp_perm, "long_row 重排 [2,0,1]")
    map_ok = True
    for i, rec in enumerate(recs_perm):
        ref = ref_by_z[rec["row_id"]]
        if not (int(got_perm[i, 0].item()) == int(ref[0].item())
                and abs(float(got_perm[i, 1].item()) - float(ref[1].item())) <= TOL):
            map_ok = False
    check(map_ok and [rec["row_id"] for rec in recs_perm] == [17, 7, 12],
          "重排后按 z 行 ID 回配不串行走", f"order={[r_['row_id'] for r_ in recs_perm]}")

    # 子批：前两行
    sub_data = (r[:2], c, z[:2])
    exp_sub = fixture.reference(sub_data)
    got_sub = solution.solve(sub_data)
    numeric_compare(got_sub, exp_sub, "long_row 子批前两行")


def craft_data(score_rows, z_values=None, n=None):
    """由“量化后整数分数”直接构造 r，使 (r*1.5).round() 恰为给定分数。"""
    m = len(score_rows)
    if n is None:
        n = max(len(s) for s in score_rows)
    rr = torch.empty((m, n), dtype=torch.float64)
    intended = torch.full((m, n), -9, dtype=torch.float64)
    for i, scores in enumerate(score_rows):
        s = torch.tensor(scores, dtype=torch.float64)
        # 令 r = s/1.5，则题设变换 (r*1.5).round() 稳定还原整数分数 s
        rr[i, :len(scores)] = s / 1.5
        intended[i, :len(scores)] = s
        if len(scores) < n:
            # 其余列给一个远离阈值的低分，避免改变分组结构时误填
            rr[i, len(scores):] = -9.0 / 1.5
    # 显式确认构造出的 r 经题设量化变换后正是目标整数分数表
    assert torch.equal(rr.mul(1.5).round(), intended), "craft_data 分数还原失败"
    cc = torch.arange(n, dtype=torch.long)[None, :]
    if z_values is None:
        z_values = list(range(m))
    zz = torch.tensor(z_values, dtype=torch.long).reshape(m, 1)
    return (rr, cc, zz)


def section_crafted():
    print("\n=== D. 构造性同分/边界探针（直接控制量化分数） ===")
    cases = []
    # 1) 全同分 4096 列：唯一同分块，稳定序即原列序，越线点深在 0.83n
    cases.append(("all-equal-4096", craft_data([[3] * 4096, [3] * 4096], z_values=[7, 12])))
    # 2) 全同分且超过 long_row 的 20000 列，跨多个 CHUNK
    cases.append(("all-equal-20000", craft_data([[0] * 20000], z_values=[17])))
    # 3) 高分唯一项 + 巨大同分块，越线落在大同分块内部
    scores = [5] + [1] * 6000 + [-3] * 4000
    cases.append(("big-tie-block-cross", craft_data([scores], z_values=[0])))
    # 4) 随机整数分数序列（多个种子、多种长度，含块边界附近长度）
    g = torch.Generator().manual_seed(20261211)
    for t, n in enumerate((511, 512, 513, 1024, 16511)):
        rows = []
        for _ in range(2):
            levels = torch.randint(-6, 7, (n,), generator=g, dtype=torch.long)
            rows.append(levels.tolist())
        cases.append((f"random-int-n{n}", craft_data(rows, z_values=[t % 3, (t + 1) % 3])))
    for tag, data in cases:
        # craft_data 内部已断言 (r*1.5).round() 还原目标整数分数；
        # 这里以未改动的 fixture.reference 为预言机做全项对照。
        exp = fixture.reference(data)
        got = solution.solve(data)
        numeric_compare(got, exp, f"crafted/{tag}")
        got_d, recs = solution.solve_detailed(data)
        cuts, k, _ = reference_cuts(data)
        pos_ok = all(
            recs[i]["rank"] == int(cuts[i].item())
            and recs[i]["col"] == int(k[i, cuts[i]].item())
            and recs[i]["valid"]
            for i in range(data[0].shape[0])
        )
        check(pos_ok, f"crafted/{tag} 位置与ID一致", f"recs={recs[:3]}")


def section_resources():
    print("\n=== E. PyTorch CPU profiler 单算子净分配闸门 (<= %d B) ===" % MEM_BUDGET)
    # warmup 由 mem_gate 在 profiler 外完成；这里所有输入均已先构造。
    mem_gate("sample F,F seed13", fixture.make(False, False, 13))
    for a in (False, True):
        for b in (False, True):
            mem_gate(f"make A={int(a)} B={int(b)} seed=13",
                     fixture.make(a, b, 13))
    lr = fixture.long_row(103)
    mem_gate("long_row 整批 3x16511", lr, repeats=2)
    r, c, z = lr
    for i in range(3):
        mem_gate(f"long_row 单独到达 row{i} z={int(z[i].item())}",
                 (r[i:i + 1], c, z[i:i + 1]))
    # 全同分超长表：归并最深、块数最多的路径
    tie_long = craft_data([[0] * 16511, [0] * 16511, [0] * 16511],
                          z_values=[7, 12, 17])
    out, mx = mem_gate("all-tie long 3x16511 (deep merge)", tie_long, repeats=2)
    exp_tie = fixture.reference(tie_long)
    check(torch.equal(out[:, 0], exp_tie[:, 0]),
          "资源区间内 all-tie 输出 ID 仍与 reference 一致")
    # 20000 列单独超长表（超过题设 long_row 规模）
    tie_20k = craft_data([[2] * 20000], z_values=[17])
    mem_gate("all-tie 20000 单列", tie_20k)

    worst_overall = max(m for _t, m, _n in MEM_READINGS)
    check(worst_overall <= MEM_BUDGET,
          f"全部 {STATS['mem_cases']} 个资源场景的单事件最大净分配",
          f"worst_overall={worst_overall}")
    print(f"  [MEM SUMMARY] cases={STATS['mem_cases']} worst_overall="
          f"{worst_overall} B budget={MEM_BUDGET} "
          f"margin={MEM_BUDGET - worst_overall} B")


def main():
    t_start = time.time()
    print("=" * 78)
    print("AI-002 run_tests —— 累计概率第一次达到 0.83 的末位词 ID 与累计质量")
    print(f"python={sys.version.split()[0]} executable={sys.executable}")
    print(f"torch={torch.__version__} threads={torch.get_num_threads()} "
          f"platform={platform.platform()} machine={platform.machine()}")
    print(f"solution.CHUNK={solution.CHUNK} THRESHOLD={solution.THRESHOLD} "
          f"MEM_BUDGET={MEM_BUDGET}")
    print("=" * 78)

    section_sample()
    section_combos()
    section_arrival()
    section_crafted()
    section_resources()

    elapsed = time.time() - t_start
    print("\n" + "=" * 78)
    print(f"覆盖统计：数值行逐项核对 {STATS['numeric_rows']} 行；"
          f"ID 核对 {STATS['id_checks']} 项；资源场景 {STATS['mem_cases']} 个；"
          f"耗时 {elapsed:.1f}s")
    print("资源读数（场景, 最大 self_cpu_memory_usage B, 最差事件）：")
    for tag, mx, name in MEM_READINGS:
        print(f"  {tag:34s} {mx:>7d}  {name}")
    if FAILURES:
        print(f"\nRUN_TESTS_RESULT FAIL —— {len(FAILURES)} 项检查未通过：")
        for f in FAILURES:
            print("  -", f)
        sys.exit(1)
    print("\nRUN_TESTS_RESULT PASS —— 功能/数值/ID/位置/到达模式/资源闸门全部通过")
    print(f"（全部质量误差远小于 1e-9；所有资源读数 <= {MEM_BUDGET} B）")
    sys.exit(0)


if __name__ == "__main__":
    main()
