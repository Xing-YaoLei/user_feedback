"""AI-20261211-B08 本地测试入口。

用题面指定解释器运行：
    /Users/.../runtime/bin/python -I run_tests.py

覆盖内容：
  1. 题面随样例 7 项预览值精确比对；
  2. 对 B08.fixture 的小档(7x10)与大档(180x60)、多个种子逐项等价比对
     （形状 / dtype / 每个元素）；
  3. 独立于参考 DP 的路径枚举 oracle（DFS 枚举 |i-j|<=4 内所有合法
     纵/横/斜单调路径），含带边界与 |L-R| 恰好为 4 的用例；
  4. 补位不参与：篡改各组末帧之后的所有列，结果不变；
  5. 偏移带外目标不可达：L=6,R=1 必须返回 >= INF；
  6. 内存：PyTorch CPU profiler 单事件正向 self_cpu_memory_usage 最大值
     不超过 1.5 MiB；
  7. 计时：与参考实现同机单线程对比，仅记录不设断言。
"""

import json
import sys
import time
from pathlib import Path

import torch

torch.set_num_threads(1)

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import B08  # noqa: E402  题面随附夹具 / 参考实现
from solution import solve_batch, INF  # noqa: E402

LIMIT_BYTES = int(1.5 * 1024 * 1024)
REPORT = {}
FAILURES = []


def check(name, cond, detail=""):
    status = "PASS" if cond else "FAIL"
    print(f"[{status}] {name}" + (f" :: {detail}" if detail and not cond else ""))
    if not cond:
        FAILURES.append(name)


# --------------------------------------------------------------------------- #
# 独立 oracle：在 |i-j| <= band 的带状区域内枚举所有单调路径
# (1,0) 纵移 / (0,1) 横移 / (1,1) 斜移，取最小累计绝对差。
# 用 memoized DFS，与 B08 的网格递推互相独立。
# --------------------------------------------------------------------------- #
def oracle(x, y, L, R, band=4):
    """独立 memoized DFS，直接按题面三种走法枚举并施加 |i-j|<=band。

    与 B08 网格递推独立：这里按路径前驱回溯（斜移/纵移/横移），
    前驱格自身也必须落在带内，起点只有 (0,0)。
    """
    from functools import lru_cache

    @lru_cache(maxsize=None)
    def dfs(i, j):
        if i == 0 and j == 0:
            return 0
        # 除 (0,0) 外，任何落在带外或在单条轴上为 0 的格都不可达。
        if i == 0 or j == 0 or abs(i - j) > band:
            return INF
        best = min(
            dfs(i - 1, j - 1),  # 斜移 (1,1)
            dfs(i - 1, j),      # 纵移 (1,0)
            dfs(i, j - 1),      # 横移 (0,1)
        )
        if best >= INF:
            return INF
        return best + abs(x[i - 1] - y[j - 1])

    return dfs(L, R)


def run_batch(data):
    return solve_batch(data["a"], data["b"], data["L"], data["R"])


# --------------------------------------------------------------------------- #
# 1. 题面随样例预览
# --------------------------------------------------------------------------- #
def test_sample_preview():
    data, _ = B08.fixture(17, 0)
    got = run_batch(data)
    want = [29, 45, 24, 50, 26, 28, 24]
    ok = got.tolist() == want
    check("sample_preview 7 项与题面预览一致", ok, str(got.tolist()))
    REPORT["sample_preview"] = {"values": got.tolist(), "want": want, "match": ok}


# --------------------------------------------------------------------------- #
# 2. 与 B08 参考 DP 逐项等价
# --------------------------------------------------------------------------- #
def test_reference_equivalence(seeds):
    total_items = 0
    fixtures = 0
    for tier in (0, 1):
        for seed in seeds:
            data, ref = B08.fixture(seed, tier)
            got = run_batch(data)
            want = ref()
            shape_ok = got.shape == want.shape
            dtype_ok = got.dtype == want.dtype
            equal = shape_ok and dtype_ok and torch.equal(got, want)
            if not equal:
                bad = (got != want).nonzero().flatten().tolist()
                check(
                    f"reference tier={tier} seed={seed}",
                    False,
                    f"shape={tuple(got.shape)} dtype={got.dtype} "
                    f"bad_idx={bad[:5]} got={got[bad[:5]].tolist()} "
                    f"want={want[bad[:5]].tolist()}",
                )
            total_items += int(want.numel())
            fixtures += 1
    check(
        "reference_equivalence 全部种子逐项相等",
        not FAILURES or not any(f.startswith("reference") for f in FAILURES),
        f"fixtures={fixtures} items={total_items}",
    )
    REPORT["reference_equivalence"] = {
        "fixtures": fixtures,
        "items_compared": total_items,
        "tiers": [0, 1],
        "seeds": list(seeds),
    }
    return total_items


# --------------------------------------------------------------------------- #
# 3. 独立路径枚举 oracle（含带边界、|L-R|=4、不可达目标）
# --------------------------------------------------------------------------- #
def test_oracle_band(cases=300):
    rng = torch.Generator().manual_seed(20261211)
    checked = 0
    edge_cases = 0
    for _ in range(cases):
        T = int(torch.randint(3, 10, (1,), generator=rng))
        x = torch.randint(-8, 9, (T,), generator=rng).tolist()
        y = torch.randint(-8, 9, (T,), generator=rng).tolist()
        Lv = int(torch.randint(1, T + 1, (1,), generator=rng))
        delta = int(torch.randint(-4, 5, (1,), generator=rng))
        Rv = max(1, min(T, Lv + delta))
        if abs(Lv - Rv) == 4:
            edge_cases += 1
        a = torch.tensor([x])
        b = torch.tensor([y])
        L = torch.tensor([Lv])
        R = torch.tensor([Rv])
        got = int(solve_batch(a, b, L, R)[0])
        want = oracle(x, y, Lv, Rv)
        if got != want:
            check("oracle_band 路径枚举一致", False,
                  f"L={Lv} R={Rv} got={got} want={want}")
            return
        checked += 1
    # 另加显式带边界与不可达用例。
    extra = [
        (5, 1), (1, 5), (6, 2), (2, 6),  # |L-R| == 4，可达
        (6, 1), (1, 6), (7, 2),          # |L-R| == 5，不可达
        (1, 1), (3, 3),
    ]
    rng2 = torch.Generator().manual_seed(7)
    for Lv, Rv in extra:
        T = max(Lv, Rv) + 2
        x = torch.randint(-8, 9, (T,), generator=rng2).tolist()
        y = torch.randint(-8, 9, (T,), generator=rng2).tolist()
        got = int(solve_batch(
            torch.tensor([x]), torch.tensor([y]),
            torch.tensor([Lv]), torch.tensor([Rv]))[0])
        want = oracle(x, y, Lv, Rv)
        if got != want:
            check("oracle_band 显式边界用例", False,
                  f"L={Lv} R={Rv} got={got} want={want}")
            return
        checked += 1
    check("oracle_band 独立路径枚举全部一致", checked > 250,
          f"cases={checked} band_edge_cases={edge_cases}")
    REPORT["oracle_band"] = {
        "cases_checked": checked,
        "band_edge_cases_seen": edge_cases,
        "unreachable_cases": ["(6,1)", "(1,6)", "(7,2)"],
    }


# --------------------------------------------------------------------------- #
# 4. 补位不参与
# --------------------------------------------------------------------------- #
def test_padding_ignored():
    data, _ = B08.fixture(3, 1)
    base = run_batch(data)
    a2 = data["a"].clone()
    b2 = data["b"].clone()
    n, T = a2.shape
    L = data["L"].tolist()
    R = data["R"].tolist()
    for g in range(n):
        for j in range(L[g], T):
            a2[g, j] = 12345
        for j in range(R[g], T):
            b2[g, j] = -12345
    mutated = solve_batch(a2, b2, data["L"], data["R"])
    ok = torch.equal(base, mutated)
    check("padding_ignored 篡改补位列结果不变", ok,
          f"diff={int((base != mutated).sum())}")
    REPORT["padding_ignored"] = {"groups": n, "unchanged": ok}


# --------------------------------------------------------------------------- #
# 5. 偏移带外目标不可达
# --------------------------------------------------------------------------- #
def test_band_rejected():
    x = [0] * 10
    y = [0] * 10
    got = int(solve_batch(
        torch.tensor([x]), torch.tensor([y]),
        torch.tensor([6]), torch.tensor([1]))[0])
    ok = got >= INF
    check("band_rejected 偏移 5 的目标不可达 (>=INF)", ok, f"got={got}")
    REPORT["band_rejected"] = {"L": 6, "R": 1, "value": got, "INF": INF}


# --------------------------------------------------------------------------- #
# 6. profiler 单事件内存上限
# --------------------------------------------------------------------------- #
def test_memory_single_event():
    from torch.profiler import profile, ProfilerActivity

    data, ref = B08.fixture(17, 1)
    a, b, L, R = data["a"], data["b"], data["L"], data["R"]

    expected = ref()
    warm = solve_batch(a, b, L, R)
    assert torch.equal(warm, expected)

    with profile(activities=[ProfilerActivity.CPU], profile_memory=True) as prof:
        out = solve_batch(a, b, L, R)

    events = sorted(prof.events(), key=lambda e: -e.self_cpu_memory_usage)
    peak = events[0]
    peak_bytes = int(peak.self_cpu_memory_usage)
    # 列出前 5 大分配，便于在报告里核对真实构成。
    top = [(e.name, int(e.self_cpu_memory_usage))
           for e in events[:5] if e.self_cpu_memory_usage > 0]
    result_ok = torch.equal(out, expected)
    ok = peak_bytes <= LIMIT_BYTES and result_ok
    check("memory_single_event 最大单事件分配 <= 1.5 MiB", ok,
          f"peak={peak_bytes} B ({peak_bytes / 1024:.1f} KiB) op={peak.name}")
    REPORT["memory_single_event"] = {
        "peak_bytes": peak_bytes,
        "peak_kib": round(peak_bytes / 1024.0, 1),
        "limit_bytes": LIMIT_BYTES,
        "limit_kib": 1536.0,
        "headroom_kib": round((LIMIT_BYTES - peak_bytes) / 1024.0, 1),
        "peak_op": peak.name,
        "top5_allocations": top,
        "results_equal": bool(result_ok),
    }


# --------------------------------------------------------------------------- #
# 7. 计时（仅记录）
# --------------------------------------------------------------------------- #
def test_timing():
    data, ref = B08.fixture(17, 1)
    a, b, L, R = data["a"], data["b"], data["L"], data["R"]
    solve_batch(a, b, L, R)

    t0 = time.perf_counter()
    for _ in range(5):
        solve_batch(a, b, L, R)
    solve_ms = (time.perf_counter() - t0) / 5 * 1e3

    t0 = time.perf_counter()
    ref()
    ref_ms = (time.perf_counter() - t0) * 1e3

    REPORT["timing_tier1"] = {
        "solution_ms": round(solve_ms, 3),
        "reference_ms": round(ref_ms, 3),
        "speedup_vs_reference": round(ref_ms / solve_ms, 2) if solve_ms else None,
        "note": "计时仅记录，题面独立目标为内存指标",
    }
    print(f"[INFO] timing solution={solve_ms:.3f} ms "
          f"reference={ref_ms:.3f} ms")


def main():
    REPORT["environment"] = {
        "python": sys.version.split()[0],
        "torch": torch.__version__,
        "threads": torch.get_num_threads(),
        "device": "cpu",
    }
    REPORT["task_shape"] = {"groups": 180, "max_frames": 60, "band": 4}

    test_sample_preview()
    items = test_reference_equivalence(seeds=range(20))
    test_oracle_band()
    test_padding_ignored()
    test_band_rejected()
    test_memory_single_event()
    test_timing()

    REPORT["coverage"] = {
        "reference_items_compared": items,
        "real_tier1_batch_groups": 180,
        "seeds_per_tier": 20,
        "note": (
            "小档(7x10)与大档(180x60)均逐项对比 B08 参考 DP；另有独立 DFS "
            "路径枚举 oracle、补位不变性、偏移带外不可达与 profiler 单事件内存检查。"
        ),
    }
    REPORT["status"] = "all_passed" if not FAILURES else "FAILED"
    print(json.dumps(REPORT, ensure_ascii=False, indent=2, allow_nan=False))
    if FAILURES:
        sys.exit(1)


if __name__ == "__main__":
    main()
