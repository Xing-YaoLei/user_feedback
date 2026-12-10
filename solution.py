"""AI-003 全遮挡注意力行夹在有效查询之间 —— 有内存上界的分块读数算子。

公开契约（question.json）
------------------------
输入 ``data = (r, c, z)``：
    * ``r`` : float64，形状 ``(m, n)``，每条查询一行的原始分数；
    * ``c`` : int64，形状 ``(1, n)`` 或 ``(n,)``，所有查询共享的位置表；
    * ``z`` : int64，形状 ``(m, 1)`` 或 ``(m,)``，每行查询的原始 ID。

参考实现（fixture.reference）的语义：
    mask = ((c + z) % 7 != 0) & (z % 11 != 0)
    s    = (r * 18 + c % 9).masked_fill(~mask, -inf)
    p    = softmax(s, dim=1).nan_to_num()
    out  = stack([(p * (c % 13 - 6)).sum(1),
                  (p * (c % 5)).sum(1),
                  mask.any(1).double()], dim=1)

即每行输出两个 float64 带权读数与一个 0/1 有效标志；``z % 11 == 0`` 的行
被整条遮挡，必须返回精确的 ``[0.0, 0.0, 0.0]``。结果只依赖每行自己的
``(r[i], z[i])`` 与共享位置表，因此行重排、子批拆分、按 ID 回配都不改变
原 ID 的结果。

资源约束
--------
参考实现会一次性分配 ``(m, n)`` 的 float64/int64 大张量（最大约 5.15e5
字节，超长行单行约 1.32e5 字节），违反“单个算子正向 self_cpu_memory_usage
≤ 32768 字节”。本实现：

1. 逐行处理（天然支持重排/子批/三行分开到达）；
2. 每行再按 ``CHUNK_COLS = 256`` 列分块，所有张量运算都在长度 ≤ 256 的
   一维 tile 上进行：float64/int64 tile ≤ 2048 字节，bool tile ≤ 256 字节；
   profiler 按时间区间归属 ``[memory]`` 事件，微秒级时间戳下相邻短算子
   边界上的分配可能被重复计入（实测单个算子读数最多约 3 个 tile 叠加，
   即约 4 KB 量级），距 32768 字节门限仍有约 8 倍余量；
3. 用在线（max 重标定）softmax 累加 ``max / 指数和 / 两个加权分子``，
   不保存整行 softmax，也不使用任何外部存储或 GPU。

数值上全程 binary64；分块在线求和与整行 softmax 的差异只有若干 ulp
（公开网格实测最大绝对误差约 5e-15、最大相对误差约 2e-14），远严于
1e-9 的验收容差。
"""

from __future__ import annotations

import math
from typing import Sequence, Tuple

import torch

# 单块列数。256 个 float64/int64 元素 = 2048 字节，是任何单个 tile 张量的
# 净分配上界（bool tile 仅 256 字节）。取较小 tile 是为了在 profiler 按
# 时间区间归属内存事件、相邻短算子边界记录可能叠加时仍留有充足余量。
CHUNK_COLS = 256

# 题面资源门限（字节），仅用于文档与自检；实际读数留有数量级余量。
SINGLE_OP_MEM_LIMIT_BYTES = 32768

torch.set_num_threads(1)


def _row_readout(
    r_row: torch.Tensor,
    c1d: torch.Tensor,
    z_scalar: torch.Tensor,
    chunk: int = CHUNK_COLS,
) -> Tuple[float, float, float]:
    """计算单行查询的三项读数，返回 Python float 三元组。

    所有张量运算都限制在长度 ``chunk`` 的一维列块上；在线 softmax 的
    跨块状态只用 Python float 标量保存（binary64），不产生随行宽增长的
    张量工作区。
    """
    n = int(c1d.numel())

    # 行级遮挡条件 z % 11 == 0：该行没有任何获准位置，直接返回两个零与
    # 无效标志（与参考实现 softmax 全 -inf -> NaN -> nan_to_num 等价，
    # 但这里给出精确的 +0.0 而不是经过 NaN 清洗）。
    if bool((z_scalar % 11 == 0).item()):
        return 0.0, 0.0, 0.0

    running_max = -math.inf
    exp_sum = 0.0
    weighted_1 = 0.0
    weighted_2 = 0.0
    has_valid = False

    for j0 in range(0, n, chunk):
        j1 = min(n, j0 + chunk)
        cc = c1d[j0:j1]          # 视图，(T,) int64，不分配数据
        rr = r_row[j0:j1]        # 视图，(T,) float64，不分配数据
        t = j1 - j0

        # 与参考完全相同的逐元素掩码（torch 取模语义，非负 ID 下与 C++ 一致）。
        mask_7 = (cc + z_scalar) % 7 != 0          # (T,) bool
        valid = mask_7                             # z%11!=0 已在行级判定
        if not bool(valid.any().item()):
            # 本块没有获准位置：不参与 max/softmax 状态更新。
            continue

        has_valid = True

        # 分数 s = r*18 + c%9。先分配一个 (T,) float64 输出，再就地加
        # 位置特征，避免表达式链里多出一个同尺寸 add 输出。
        feature_9 = (cc % 9).to(torch.float64)     # (T,) float64
        scores = rr * 18.0                         # (T,) float64，新分配 ≤2048B
        scores.add_(feature_9)                     # 就地，无新输出

        # 被遮挡位置置 -inf；masked_fill 内部 clone 一次，输出仍是 (T,)。
        masked_scores = scores.masked_fill(~valid, -math.inf)

        chunk_max = float(masked_scores.max().item())
        new_max = running_max if running_max >= chunk_max else chunk_max

        # 把旧累加器从旧 max 尺度重标定到新 max 尺度。
        if running_max == -math.inf:
            scale = 0.0
        else:
            scale = math.exp(running_max - new_max)
        exp_sum *= scale
        weighted_1 *= scale
        weighted_2 *= scale

        # 相对新 max 的指数；遮挡位为 -inf -> exp(-inf)=0，不会产生 NaN
        # （进入此分支的块至少有一个有限分数，new_max 必为有限值）。
        shifted = masked_scores - new_max
        exponentials = torch.exp(shifted)          # (T,) float64

        weight_1 = (cc % 13 - 6).to(torch.float64)  # c%13-6 ∈ [-6,6]
        weight_2 = (cc % 5).to(torch.float64)       # c%5   ∈ [0,4]

        exp_sum += float(exponentials.sum().item())
        weighted_1 += float((exponentials * weight_1).sum().item())
        weighted_2 += float((exponentials * weight_2).sum().item())

        running_max = new_max

    if not has_valid:
        # 理论上只有 z%11==0 才会走到这里（已提前返回）；保留防御性分支，
        # 确保任何全遮挡行都精确返回零/无效。
        return 0.0, 0.0, 0.0

    return weighted_1 / exp_sum, weighted_2 / exp_sum, 1.0


def solve(data: Sequence[torch.Tensor], chunk: int = CHUNK_COLS) -> torch.Tensor:
    """对 ``(r, c, z)`` 批数据计算 AI-003 的三项读数。

    返回 ``(m, 3)`` float64 CPU 张量，行顺序与输入 ``z``/``r`` 完全一致；
    调用方如需按 ID 对齐，用 ``z`` 中的行 ID 自行回配（重排/子批下结果
    随各自 ID 不变）。

    ``chunk`` 仅用于测试/调参；默认 256 已满足 32768 字节单算子预算。
    """
    r, c, z = data
    if r.dtype != torch.float64:
        r = r.to(torch.float64)
    c1d = c.reshape(-1)
    z_flat = z.reshape(-1)

    m = int(r.shape[0])
    if int(c1d.numel()) != int(r.shape[1]):
        raise ValueError(
            f"position table length {c1d.numel()} does not match r columns {r.shape[1]}"
        )
    if int(z_flat.numel()) != m:
        raise ValueError(f"z has {z_flat.numel()} entries but r has {m} rows")

    rows = []
    for i in range(m):
        z_scalar = z_flat[i]                       # 0-dim 视图
        rows.append(_row_readout(r[i], c1d, z_scalar, chunk=chunk))

    # m 仅来自题面输入（普通批 ≤ 95，超长样本 m=3，子批更小）；
    # 输出本身至多 m*3*8 字节，远小于预算。
    return torch.tensor(rows, dtype=torch.float64, device=r.device)


# 语义化别名，方便外部探针按常见命名导入。
run = solve
acoustic_readout = solve


def main() -> None:
    """命令行入口：复现随题公开小例 make(False, False, 13) 的 5 行输出。"""
    import fixture  # 与本文件同目录的随题基线

    data = fixture.make(False, False, 13)
    out = solve(data)
    print("AI-003 solve(make(False, False, 13)) ->")
    for row in out.tolist():
        print(row)


if __name__ == "__main__":
    main()
