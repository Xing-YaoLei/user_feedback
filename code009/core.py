"""CODE-009 簇名复核组件（最优沿用簇名时的样本证据）。

两种输入形态：

* 基础复核（sample/samples.py 第 9 号输出）：``rows`` 为
  ``[[样本编号, 旧簇编号, 新簇编号], ...]`` 的列表，簇编号为任意非负整数。
  输出两版之间“拆开 / 新并在一起”的样本对计数、每类字典序最小的实际编号对
  以及整体可互换标志。
* 扩展命名复核（sample/rounds.py 第 9 号输出）：``{"k": K, "rows": ...,
  "focus": [old, new]}``，旧版与新版各有编号 ``0..k-1`` 的一套名字（允许没有
  样本的名字）。在基础复核结果之外，求以“能沿用旧名的原始样本数”最大为目标的
  一一对应，并对每个实际出现的旧新组合给出其在**所有**最优命名下的状态
  （必定保留 / 可能保留 / 必定改名）；focus 处于“可能保留”时附两份最优且对它
  作出相反决定的完整旧→新对照表。

所有算法均为确定性、仅用 Python 标准库；计数使用整数，无浮点。
"""

from __future__ import annotations

from collections import Counter, deque
from typing import Any, Iterable, Sequence

STATUS_KEEP = "always_kept"      # 必定保留：每份最优对照表都匹配该组合
STATUS_MAY = "possible"          # 可能保留：存在匹配与不匹配的两种最优表
STATUS_RENAME = "always_renamed"  # 必定改名：没有任何最优表匹配该组合

ROWS = Sequence[Sequence[int]]


# ---------------------------------------------------------------------------
# 基础：样本对复核
# ---------------------------------------------------------------------------

def scan_rows(rows: Iterable[Sequence[int]]) -> dict[str, Any]:
    """单趟扫描，汇总配对计数与每个 (旧,新) 单元的样本数和最小样本编号。

    返回的 ``cells`` 以 ``(old, new)`` 为键，值为 ``[样本数, 最小样本编号]``。
    物理行序任意，结果与次序无关。
    """
    old_count: Counter[int] = Counter()
    new_count: Counter[int] = Counter()
    cells: dict[tuple[int, int], list[int]] = {}
    n = 0
    for row in rows:
        sid, old, new = int(row[0]), int(row[1]), int(row[2])
        n += 1
        old_count[old] += 1
        new_count[new] += 1
        key = (old, new)
        cell = cells.get(key)
        if cell is None:
            cells[key] = [1, sid]
        else:
            cell[0] += 1
            if sid < cell[1]:
                cell[1] = sid
    return {
        "n": n,
        "old_count": old_count,
        "new_count": new_count,
        "cells": cells,
    }


def _lex_min_pairs(cells: dict[tuple[int, int], list[int]]):
    """求拆开类与并到一起类的字典序最小实际编号对（归一化为 u<v）。

    对同一个旧簇，按样本编号升序看其各 (旧,新) 单元的最小编号：全局最小编号
    所在单元的新名记为 c；其后第一个新名 != c 的单元最小编号，就是该旧簇内
    字典序最小的拆开对。跨旧簇取元组最小即全局答案。并到一起类对称地按新簇处理。
    """
    by_old: dict[int, list[tuple[int, int]]] = {}
    by_new: dict[int, list[tuple[int, int]]] = {}
    for (old, new), (_cnt, min_sid) in cells.items():
        by_old.setdefault(old, []).append((min_sid, new))
        by_new.setdefault(new, []).append((min_sid, old))

    split_pair = None  # 同旧簇、不同新簇
    for lst in by_old.values():
        lst.sort()  # 按单元内最小样本编号升序
        (m_sid, ref_new) = lst[0]
        q_sid = None
        for min_sid, new in lst[1:]:
            if new != ref_new:
                q_sid = min_sid
                break
        if q_sid is not None:
            cand = (m_sid, q_sid) if m_sid < q_sid else (q_sid, m_sid)
            if split_pair is None or cand < split_pair:
                split_pair = cand

    merge_pair = None  # 不同旧簇、同新簇
    for lst in by_new.values():
        lst.sort()
        (m_sid, ref_old) = lst[0]
        q_sid = None
        for min_sid, old in lst[1:]:
            if old != ref_old:
                q_sid = min_sid
                break
        if q_sid is not None:
            cand = (m_sid, q_sid) if m_sid < q_sid else (q_sid, m_sid)
            if merge_pair is None or cand < merge_pair:
                merge_pair = cand

    return split_pair, merge_pair


def review_from_scan(scan: dict[str, Any]) -> dict[str, Any]:
    """由 :func:`scan_rows` 的汇总结果计算基础复核字段（可与矩阵构建共用扫描）。"""
    n = scan["n"]
    old_count = scan["old_count"]
    new_count = scan["new_count"]
    cells = scan["cells"]

    pair_total = n * (n - 1) // 2
    same_old = sum(c * (c - 1) // 2 for c in old_count.values())
    same_new = sum(c * (c - 1) // 2 for c in new_count.values())
    same_both = sum(cnt * (cnt - 1) // 2 for cnt, _m in cells.values())

    # 拆开：同旧簇但不同新簇；并到一起：不同旧簇但同新簇。
    split_count = same_old - same_both
    merge_count = same_new - same_both
    # 两版都不同的对（既未拆开也未合并）。
    different_both = pair_total - same_old - same_new + same_both

    split_pair, merge_pair = _lex_min_pairs(cells)

    # 计数非零时例证必能找到；此处保持一致性自检。
    if split_count > 0 and split_pair is None:  # pragma: no cover - 理论不可达
        raise RuntimeError("拆开计数为正却找不到字典序最小例证对")
    if merge_count > 0 and merge_pair is None:  # pragma: no cover - 理论不可达
        raise RuntimeError("并到一起计数为正却找不到字典序最小例证对")

    interchangeable = split_count == 0 and merge_count == 0

    return {
        "sample_count": n,
        "pair_total": pair_total,
        "same_old_pairs": same_old,
        "same_new_pairs": same_new,
        "same_in_both_pairs": same_both,
        "different_in_both_pairs": different_both,
        "split_pairs": {
            "count": split_count,
            "lex_min_pair": list(split_pair) if split_pair is not None else None,
        },
        "merged_pairs": {
            "count": merge_count,
            "lex_min_pair": list(merge_pair) if merge_pair is not None else None,
        },
        "interchangeable": interchangeable,
        "used_old_labels": len(old_count),
        "used_new_labels": len(new_count),
    }


def pair_review(rows: Iterable[Sequence[int]]) -> dict[str, Any]:
    """基础复核：各类样本对计数、字典序最小例证对、整体可互换标志。"""
    return review_from_scan(scan_rows(rows))


def analyze_base(rows: ROWS) -> dict[str, Any]:
    """基础形态的完整结果（JSON 可序列化）。"""
    review = pair_review(rows)
    return {"case": "CODE-009", "mode": "base", **review}


# ---------------------------------------------------------------------------
# 扩展：最大权完美匹配（整数 Hungarian / Kuhn-Munkres）
# ---------------------------------------------------------------------------

def hungarian_max(weight: Sequence[Sequence[int]]) -> tuple[list[int], list[int], list[int]]:
    """求最大权完美匹配。

    返回 ``(assign, lx, ly)``：``assign[i]`` 为旧名 i 被指派的新名；
    整数对偶标号满足 ``lx[i] + ly[j] >= weight[i][j]``，且每条匹配边取等号，
    最优值 ``OPT = sum(lx) + sum(ly) = sum(weight[i][assign[i]])``。
    """
    k = len(weight)
    if k == 0:
        return [], [], []
    w = [[int(x) for x in row] for row in weight]
    lx = [max(row) for row in w]
    ly = [0] * k
    match_x = [-1] * k  # 旧名 i -> 新名 j
    match_y = [-1] * k  # 新名 j -> 旧名 i

    for root in range(k):
        if match_x[root] != -1:
            continue
        in_s = [False] * k
        in_t = [False] * k
        parent = [-1] * k       # 到达新名 j 的那条零差边来自哪个旧名
        slack = [0] * k
        slack_from = [root] * k

        in_s[root] = True
        for j in range(k):
            slack[j] = lx[root] + ly[j] - w[root][j]

        while True:
            delta = None
            jbest = -1
            for j in range(k):
                if not in_t[j] and (delta is None or slack[j] < delta):
                    delta = slack[j]
                    jbest = j
            if delta < 0:  # 标号不变量下不应发生
                raise RuntimeError("Hungarian 出现负 slack，输入或实现有误")

            if delta:
                for i in range(k):
                    if in_s[i]:
                        lx[i] -= delta
                for j in range(k):
                    if in_t[j]:
                        ly[j] += delta
                for j in range(k):
                    if not in_t[j]:
                        slack[j] -= delta

            in_t[jbest] = True
            parent[jbest] = slack_from[jbest]

            matched_row = match_y[jbest]
            if matched_row == -1:
                # 找到自由新名，沿 parent 链增广。
                j = jbest
                while j != -1:
                    i = parent[j]
                    prev_j = match_x[i]
                    match_x[i] = j
                    match_y[j] = i
                    j = prev_j if prev_j != j else -1
                break

            # 该新名已匹配：把其旧名加入交替树 S，并用它更新 slack。
            in_s[matched_row] = True
            for j in range(k):
                if not in_t[j]:
                    gap = lx[matched_row] + ly[j] - w[matched_row][j]
                    if gap < slack[j]:
                        slack[j] = gap
                        slack_from[j] = matched_row

    # ---- 不变量自检（O(k^2)，开销相对算法可忽略）----
    if sorted(match_x) != list(range(k)) or sorted(match_y) != list(range(k)):
        raise RuntimeError("Hungarian 未得到完美匹配")
    opt_by_match = 0
    for i in range(k):
        j = match_x[i]
        opt_by_match += w[i][j]
        for jj in range(k):
            if lx[i] + ly[jj] < w[i][jj]:
                raise RuntimeError("Hungarian 对偶可行性被破坏")
        if lx[i] + ly[j] != w[i][j]:
            raise RuntimeError("Hungarian 匹配边未取等号")
    if opt_by_match != sum(lx) + sum(ly):
        raise RuntimeError("Hungarian 强对偶等式不成立")

    return match_x, lx, ly


# ---------------------------------------------------------------------------
# 等号图的交替有向图与 SCC 分类
# ---------------------------------------------------------------------------

def build_equality_digraph(w: Sequence[Sequence[int]], assign: Sequence[int],
                           lx: Sequence[int], ly: Sequence[int]):
    """构造等号图对应的交替有向图。

    节点：``0..k-1`` 为旧名（L），``k+j`` 为新名 j（R）。
    非匹配等号边 (i,j) 加弧 L_i -> R_j；匹配边 (i, assign[i]) 加弧 R_j -> L_i。
    返回邻接表，弧条目为 ``(to, i, j, kind)``，kind=0 为 L->R 非匹配弧，
    kind=1 为 R->L 匹配弧。
    """
    k = len(w)
    size = 2 * k
    adj: list[list[tuple[int, int, int, int]]] = [[] for _ in range(size)]
    for i in range(k):
        for j in range(k):
            if lx[i] + ly[j] != w[i][j]:
                continue
            if assign[i] == j:
                adj[k + j].append((i, i, j, 1))
            else:
                adj[i].append((k + j, i, j, 0))
    return adj


def kosaraju(adj: Sequence[Sequence[tuple[int, int, int, int]]]) -> list[int]:
    """返回每个节点的 SCC 编号（0..c-1）。节点数 ≤ 160，递归足够。"""
    n = len(adj)
    radj: list[list[int]] = [[] for _ in range(n)]
    for u, arcs in enumerate(adj):
        for (v, _i, _j, _kind) in arcs:
            radj[v].append(u)

    seen = [False] * n
    order: list[int] = []

    def dfs1(v: int) -> None:
        seen[v] = True
        for (to, _i, _j, _kind) in adj[v]:
            if not seen[to]:
                dfs1(to)
        order.append(v)

    for v in range(n):
        if not seen[v]:
            dfs1(v)

    comp = [-1] * n

    def dfs2(v: int, c: int) -> None:
        comp[v] = c
        for u in radj[v]:
            if comp[u] == -1:
                dfs2(u, c)

    cid = 0
    for v in reversed(order):
        if comp[v] == -1:
            dfs2(v, cid)
            cid += 1
    return comp


def directed_path(adj, src: int, dst: int):
    """在交替有向图中求 src->dst 的一条简单路径，返回弧列表；不可达返回 None。"""
    if src == dst:
        return []
    parent_node: dict[int, int] = {src: -1}
    parent_arc: dict[int, tuple[int, int, int, int]] = {}
    q = deque([src])
    while q:
        v = q.popleft()
        if v == dst:
            break
        for arc in adj[v]:
            to = arc[0]
            if to not in parent_node:
                parent_node[to] = v
                parent_arc[to] = arc
                q.append(to)
    if dst not in parent_node:
        return None
    arcs: list[tuple[int, int, int, int]] = []
    cur = dst
    while cur != src:
        arcs.append(parent_arc[cur])
        cur = parent_node[cur]
    arcs.reverse()
    return arcs


def flip_cycle(assign: Sequence[int], cycle_arcs) -> list[int]:
    """沿交替环翻转匹配：对环上每条 L->R（非匹配）弧把旧名指派到其新名。"""
    p2 = list(assign)
    for (_to, i, j, kind) in cycle_arcs:
        if kind == 0:
            p2[i] = j
    return p2


def classify_cells(w, assign, lx, ly, comp):
    """对每个单元返回状态。键为 (i,j)，值为状态字符串（含零权单元）。"""
    k = len(w)
    status: dict[tuple[int, int], str] = {}
    for i in range(k):
        for j in range(k):
            equality = lx[i] + ly[j] == w[i][j]
            if assign[i] == j:
                # 所选最优匹配中的边：与对偶标号取等；同 SCC 说明存在交替环
                # 可把它换出 -> 可能保留，否则所有最优表都含它 -> 必定保留。
                status[(i, j)] = (
                    STATUS_MAY if comp[i] == comp[k + j] else STATUS_KEEP
                )
            elif not equality:
                # 非等号边不可能出现在任何最优匹配中。
                status[(i, j)] = STATUS_RENAME
            else:
                # 非匹配等号边：与对应右节点同 SCC 才位于某个交替环上，
                # 即存在使用它的最优表；而当前匹配不使用它。
                status[(i, j)] = (
                    STATUS_MAY if comp[i] == comp[k + j] else STATUS_RENAME
                )
    return status


def build_focus_witnesses(k, w, assign, lx, ly, comp, adj, focus, opt):
    """当 focus 状态为 possible 时，构造两份最优且决定相反的完整对照表。

    返回 ``(retain_mapping, rename_mapping)``；若 focus 不是 possible 返回 None。
    """
    fo, fn = int(focus[0]), int(focus[1])
    if not (0 <= fo < k and 0 <= fn < k):
        raise ValueError(f"focus {focus} 超出 k={k} 的名字范围")
    status = classify_cells(w, assign, lx, ly, comp)[(fo, fn)]
    if status != STATUS_MAY:
        return None

    # 一份匹配 focus、一份不匹配；优先直接用 canonical 匹配充当已符合决定的那方，
    # 另一方沿交替环翻转构造。
    if assign[fo] == fn:
        retain = list(assign)
        # 需要一份 p[fo] != fn 的最优表：翻包含匹配边 R_fn -> L_fo 的环，
        # 即找 L_fo -> R_fn 的有向路径，再加上该匹配弧构成环。
        path = directed_path(adj, fo, k + fn)
        if path is None:  # 同 SCC 分类保证可达
            raise RuntimeError("focus 可能保留却找不到换出环")
        cycle = path + [(fo, fo, fn, 1)]  # 匹配弧 R_fn -> L_fo
        rename = flip_cycle(assign, cycle)
    else:
        rename = list(assign)
        # 需要一份 p[fo] == fn 的最优表：focus 是非匹配等号弧 L_fo -> R_fn，
        # 找 R_fn -> L_fo 的路径与该弧构成环。
        path = directed_path(adj, k + fn, fo)
        if path is None:
            raise RuntimeError("focus 可能保留却找不到换入环")
        cycle = [(k + fn, fo, fn, 0)] + path  # 非匹配弧 L_fo -> R_fn
        retain = flip_cycle(assign, cycle)

    _verify_witness(w, retain, opt, fo, fn, True)
    _verify_witness(w, rename, opt, fo, fn, False)
    return retain, rename


def _score(w: Sequence[Sequence[int]], mapping: Sequence[int]) -> int:
    return sum(w[i][mapping[i]] for i in range(len(w)))


def _verify_witness(w, mapping, opt, fo, fn, expects_match: bool) -> None:
    if sorted(mapping) != list(range(len(w))):
        raise RuntimeError("见证对照表不是 0..k-1 的一一对应")
    if _score(w, mapping) != opt:
        raise RuntimeError("见证保留总数不是最优值")
    matches = mapping[fo] == fn
    if matches != expects_match:
        raise RuntimeError("见证对 focus 的决定与预期相反")


# ---------------------------------------------------------------------------
# 扩展形态总装
# ---------------------------------------------------------------------------

def _matrix_from_scan(k: int, scan: dict[str, Any]) -> list[list[int]]:
    w = [[0] * k for _ in range(k)]
    for (old, new), cell in scan["cells"].items():
        if not (0 <= old < k and 0 <= new < k):
            raise ValueError(
                f"行中簇编号 ({old},{new}) 超出扩展约定 0..k-1（k={k}）；"
                "扩展输入要求两版名字各为编号 0 到 k-1 的一套"
            )
        w[old][new] = cell[0]
    return w


def analyze_extended(payload: dict[str, Any]) -> dict[str, Any]:
    """扩展命名复核的完整结果（JSON 可序列化）。"""
    k = int(payload["k"])
    rows = payload["rows"]
    focus = payload.get("focus")

    scan = scan_rows(rows)
    review = review_from_scan(scan)
    w = _matrix_from_scan(k, scan)

    assign, lx, ly = hungarian_max(w)
    opt = sum(w[i][assign[i]] for i in range(k))
    # Hungarian 自检已保证 sum(lx)+sum(ly)==opt。
    adj = build_equality_digraph(w, assign, lx, ly)
    comp = kosaraju(adj)
    status_map = classify_cells(w, assign, lx, ly, comp)

    observed = sorted(scan["cells"].keys())
    conclusions = []
    for (i, j) in observed:
        conclusions.append({
            "old": i,
            "new": j,
            "samples": int(scan["cells"][(i, j)][0]),
            "status": status_map[(i, j)],
            "in_canonical_mapping": assign[i] == j,
        })

    result: dict[str, Any] = {
        "case": "CODE-009",
        "mode": "extended",
        "k": k,
        "focus": list(focus) if focus is not None else None,
        **review,
        "naming": {
            "mapping": list(assign),
            "kept": opt,
            "is_bijection": sorted(assign) == list(range(k)),
        },
        "conclusions": conclusions,
        "status_counts": {
            STATUS_KEEP: sum(1 for c in conclusions if c["status"] == STATUS_KEEP),
            STATUS_MAY: sum(1 for c in conclusions if c["status"] == STATUS_MAY),
            STATUS_RENAME: sum(1 for c in conclusions if c["status"] == STATUS_RENAME),
        },
        "focus_conclusion": None,
        "focus_witnesses": None,
    }

    if focus is not None:
        fo, fn = int(focus[0]), int(focus[1])
        if not (0 <= fo < k and 0 <= fn < k):
            raise ValueError(f"focus {focus} 超出 k={k} 的名字范围")
        fstatus = status_map[(fo, fn)]
        observed_focus = (fo, fn) in scan["cells"]
        result["focus_conclusion"] = {
            "old": fo,
            "new": fn,
            "observed": observed_focus,
            "samples": int(scan["cells"][(fo, fn)][0]) if observed_focus else 0,
            "status": fstatus,
            "canonical_mapping_matches": assign[fo] == fn,
        }
        if fstatus == STATUS_MAY:
            witnesses = build_focus_witnesses(
                k, w, assign, lx, ly, comp, adj, focus, opt)
            retain_map, rename_map = witnesses
            result["focus_witnesses"] = {
                "focus": [fo, fn],
                "retain": {
                    "decision": "keep",
                    "matches_focus": True,
                    "mapping": retain_map,
                    "kept": opt,
                },
                "rename": {
                    "decision": "rename",
                    "matches_focus": False,
                    "mapping": rename_map,
                    "kept": opt,
                },
            }

    return result


# ---------------------------------------------------------------------------
# 统一入口
# ---------------------------------------------------------------------------

def analyze(payload: Any) -> dict[str, Any]:
    """按输入形态分派：list/tuple 为基础 rows；dict 且含 k/rows 为扩展。"""
    if isinstance(payload, (list, tuple)):
        return analyze_base(payload)
    if isinstance(payload, dict):
        if "k" in payload and "rows" in payload:
            return analyze_extended(payload)
        if "rows" in payload:  # 容错：{"rows": [...]} 视为基础形态
            return analyze_base(payload["rows"])
    raise ValueError(
        "无法识别的 CODE-009 输入：应为行列表（基础）或 "
        '{"k": K, "rows": [...], "focus": [a,b]}（扩展）'
    )


def analyze_json_text(text: str) -> dict[str, Any]:
    import json
    return analyze(json.loads(text))
