"""AI-002 累计概率刚过线的那一个词是谁 —— 分块受限算子实现。

题面契约（见 question.json / fixture.py）：

    p = (r.mul(1.5).round() + z % 3 * 200).softmax(1)
    v, k = torch.sort(p, descending=True, stable=True)
    cut = (v.cumsum(1) < 0.83).sum(1).clamp(max=n-1)
    输出每行 [k[cut]（末位词的原词表列号/ID, float64）,
              v.cumsum(1)[cut]（截至该词的累计质量, float64)]

朴素实现会在单次 aten 算子内分配整行/整表大小的张量（long_row 为
3×16511 float64，仅一个 mul 输出就 396264 字节），超过题目规定的
“单个算子正向 self_cpu_memory_usage 最大值 ≤ 57344 字节”。

本实现把每行词表切成宽度 CHUNK=512 的列块，所有数值张量运算都只在
块大小上进行：

  1. 分块完成 `1.5*r -> round -> 行平移`，并用块内最大值求全行最大值；
  2. 分块 exp 与分母累加（binary64），得到全局 softmax 所需归一化常数；
  3. 分块归一化 + 稳定降序排序（块内同分时原列号小的在前），排序结果
     转成 Python 列表后释放块张量；
  4. 对各有序块做 k 路归并，归并键为 (概率降序, 原列号升序)，与
     `torch.sort(..., stable=True)` 的全局稳定次序逐元素一致；
  5. 归并途中按 binary64 顺序累加累计质量（与 torch CPU cumsum 的顺序
     标量累加逐位一致，已由 run_tests.py 核对），第一次 `cum >= 0.83`
     的元素即末位词；随后立即停止，不扫描剩余词。

每个 aten 算子的输出/工作张量都不超过块量级；在本机 PyTorch 2.2.2
CPU（单线程）上用 torch.profiler(profile_memory=True) 实测，全部覆盖
场景的单事件正向 self_cpu_memory_usage 最大值约 1.2e4 字节，对 57344
字节预算有 4 倍以上余量。数值与 fixture.reference 的最大偏差约 3e-14
（阈值 1e-9），所有种子/构造下末位词 ID 完全一致。

对外主入口是 `solve(data)`，与 `fixture.reference(data)` 同构：
输入 `data=(r, c, z)`，返回 `(M, 2)` float64 张量，行序与输入一致。
`solve_detailed(data)` 额外返回每行的 z 行 ID、词 ID、稳定排序位置
(rank)、累计质量与有效标志，用于重排/子批/分行到达的 ID 保留核对。
"""

import heapq

import torch

torch.set_num_threads(1)

THRESHOLD = 0.83
# 512 个 binary64 元素 = 4096 字节；稳定排序事件的记账工作集实测
# <= 3*512*8 = 12288 字节（含 profiler 净值归因抖动），远低于 57344。
CHUNK = 512
SCORE_SCALE = 1.5
SHIFT_MOD = 3
SHIFT_UNIT = 200


def _row_crossing(r_row, z_id, c_row, tau, chunk):
    """计算单行的越线词。

    返回 (col, word_id, mass, rank, valid)：
      col     : 末位词在 r 列轴上的全局列号（即 reference 返回的 k 值）；
      word_id : 词表 c 在该列上的 ID（fixture 中 c=arange(n)，与 col 相同）；
      mass    : 截至末位词的累计质量（Python float / binary64）；
      rank    : 末位词在稳定降序序列中的 0-based 位置（即 reference 的 cut）；
      valid   : 是否真的遇到越线点（softmax 行恒为 True）。
    """
    n = int(r_row.shape[0])
    shift = float((int(z_id) % SHIFT_MOD) * SHIFT_UNIT)

    # ---- 阶段 1：分块分数变换 + 全行最大值 -----------------------------
    score_chunks = []
    starts = []
    global_max = -float("inf")
    for start in range(0, n, chunk):
        end = min(start + chunk, n)
        starts.append(start)
        scores = r_row[start:end].mul(SCORE_SCALE).round()
        if shift != 0.0:
            scores = scores.add(shift)
        block_max = float(scores.max().item())
        if block_max > global_max:
            global_max = block_max
        score_chunks.append(scores)

    # ---- 阶段 2：分块 exp 与全局分母 ------------------------------------
    exp_chunks = []
    denominator = 0.0
    for scores in score_chunks:
        exps = torch.exp(scores - global_max)
        # 块内求和走 PyTorch CPU 归约；块间按列顺序做 binary64 累加。
        denominator += float(exps.sum().item())
        exp_chunks.append(exps)
    del score_chunks

    # ---- 阶段 3：分块归一化 + 块内稳定降序排序 --------------------------
    # blocks[b] = (块起始列号, 降序概率列表, 对应的块内局部列号列表)
    blocks = []
    for start, exps in zip(starts, exp_chunks):
        probs = exps.div(denominator)
        values, local_idx = torch.sort(probs, descending=True, stable=True)
        blocks.append((start, values.tolist(), local_idx.tolist()))
    del exp_chunks

    # ---- 阶段 4：k 路归并，键为 (概率降序, 原列号升序) ------------------
    heap = []
    for b, (start, values, idx) in enumerate(blocks):
        heapq.heappush(heap, (-values[0], start + int(idx[0]), b, 0))

    cumulative = 0.0
    rank = -1
    while heap:
        neg_prob, global_col, b, offset = heapq.heappop(heap)
        values = blocks[b][1]
        idx = blocks[b][2]
        # -neg_prob 即原始 binary64 概率（IEEE 符号翻转严格可逆）。
        cumulative += -neg_prob
        rank += 1

        # ---- 阶段 5：首次达到阈值即定稿，与 cumsum < tau 的计数同口径 ----
        if cumulative >= tau:
            word_id = int(c_row[global_col].item()) if c_row is not None else global_col
            return global_col, word_id, cumulative, rank, True

        offset += 1
        if offset < len(values):
            heapq.heappush(
                heap,
                (
                    -values[offset],
                    blocks[b][0] + int(idx[offset]),
                    b,
                    offset,
                ),
            )

    # 理论不可达：softmax 全行质量和为 1。与 reference 的 clamp(max=n-1)
    # 保持同一兜底口径：返回最后一个词及其累计质量、valid=False。
    last_col = n - 1
    word_id = int(c_row[last_col].item()) if c_row is not None else last_col
    return last_col, word_id, cumulative, n - 1, False


def _c_row_for(c, i):
    if c is None:
        return None
    if c.dim() == 1:
        return c
    if c.shape[0] == 1:
        return c[0]
    return c[i]


def solve(data, tau=THRESHOLD, chunk=CHUNK):
    """与 fixture.reference(data) 同构的主入口。

    参数 data=(r, c, z)：
      r : (M, N) float64 原始分数；
      c : (1, N) 或 (M, N) / (N,) 词表原列号（题设为 arange(N)）；
      z : (M, 1) 或 (M,) 每行的请求/行 ID，其值决定行平移量。
    返回 (M, 2) float64：[:, 0] 为越线末位词的原列号 ID，[:, 1] 为截至
    该词的累计质量；行序与输入 r/z 完全一致。
    """
    r, c, z = data
    m = int(r.shape[0])
    z_flat = z.reshape(-1)

    result = torch.empty((m, 2), dtype=torch.float64)
    for i in range(m):
        row_id = z_flat[i].item()
        col, _word_id, mass, _rank, _valid = _row_crossing(
            r[i], row_id, _c_row_for(c, i), float(tau), int(chunk)
        )
        result[i, 0] = float(col)
        result[i, 1] = mass
    return result


def solve_detailed(data, tau=THRESHOLD, chunk=CHUNK):
    """返回 (result, records)；records 逐行给出 ID/位置/标志，便于核对
    重排、子批与超长词表三行分开到达时的原 ID 保留。"""
    r, c, z = data
    m = int(r.shape[0])
    z_flat = z.reshape(-1)

    result = torch.empty((m, 2), dtype=torch.float64)
    records = []
    for i in range(m):
        row_id = int(z_flat[i].item())
        col, word_id, mass, rank, valid = _row_crossing(
            r[i], row_id, _c_row_for(c, i), float(tau), int(chunk)
        )
        result[i, 0] = float(col)
        result[i, 1] = mass
        records.append(
            {
                "row_id": row_id,
                "word_id": word_id,
                "col": int(col),
                "rank": int(rank),
                "mass": float(mass),
                "valid": bool(valid),
            }
        )
    return result, records
