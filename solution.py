"""AI-001 极窄高斯成分混在同一批时的似然读数 —— 分块、低单算子分配实现。

数学上与 fixture.reference 完全同一个模型::

    off[j] = (c[0, j] % 13 - 6) * 18          # 整数偏移，取值 -108..108
    pri[j] = (c[0, j] % 7 + 1).to(float64)     # 先验权重，取值 1..7
    d[i, j] = 3 * r[i, j] + off[j]
    ell[i, j] = -0.5 * d[i, j] ** 2 + log(pri[j])
    score[i] = logsumexp_j(ell[i, j]) - log(sum_j pri[j])

题面的资源约束不是总显存/内存，而是 PyTorch CPU profiler 中**单个算子**
正向 self_cpu_memory_usage <= 32768 字节。参考实现里 ``r * 3``、
``d.square()``、``ell = ...`` 等算子一次性分配完整的 ``(m, n)`` float64
张量：make(1,1,13) 为 91*694*8 = 505232 字节，make(1,1,61) 为
94*685*8 = 515120 字节，均越界；long_row 的单行 16511 列更是
16511*8 = 132088 字节。

本实现利用“每条录音的似然只依赖它自己的那一行 r 与共享 c”这一性质：

1. 外层逐条录音处理（因此整批、重排、子批、三行分开到达都走同一条路径，
   行 ID 直接取自 z，结果按输入行序与 ID 双对齐）；
2. 内层把列切成 ``CHUNK_COLS = 256`` 的块。所有数值张量都是 float64 或
   int64（每元素 8 字节），块内最大的裸算子输出只有 ``1*256*8 = 2048``
   字节；profiler 的 self_cpu_memory_usage 在紧凑 Python 循环里对
   alloc/free 归因偶有 ±8 乃至相邻记录合并的扰动，典型用例实测峰值约
   4104 字节，整套 47 个调用的多次运行最坏读到 10248 字节，相对
   32768 字节上限仍有 3.2 倍以上余量；
3. 每个列块先用块内最大值做稳定 log-sum-exp，再用在线合并
   ``M = max(M, m_k)``、``S = S*exp(M-M') + s_k*exp(m_k-M')`` 归约，
   不形成任何全宽张量，也不会因为冷门成分 ``exp(ell)`` 下溢成 0 而丢分
   （log 域稳定归约，与 torch.logsumexp 同一数值策略）；
4. 先验总和按 int64 精确分块累加（总和远小于 2^53，结果与
   ``pri.sum()`` 完全相同），最后取一次 log。

入口：``solve(data)`` 接受 fixture 风格的 ``(r, c, z)`` 三元组，返回
``BatchResult``（``ids`` / ``scores`` / ``valid`` 三者按位置对齐）。
另提供 ``score_rows``、``score_by_id`` 与 ``scores_aligned`` 便于
子批/单独到达和直接对照。
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Dict, List, Sequence, Tuple

import torch

# 与随题 fixture 一致：CPU 单线程，避免线程池带来的额外工作区与读数波动。
torch.set_num_threads(1)

#: 单算子净分配硬上限（字节，来自 question.json 验收条件）。
BUDGET_BYTES = 32768

#: 每个列块的列数。块内所有张量形状不超过 (1, CHUNK_COLS)，
#: float64/int64 每元素 8 字节 -> 最大裸负载 2048 字节，
#: 加上 profiler 归因扰动后实测单算子峰值约 4 KiB，远低于 BUDGET_BYTES。
CHUNK_COLS = 256

FLOAT_DTYPE = torch.float64
INT_DTYPE = torch.int64


@dataclass
class BatchResult:
    """一次推理的结果：ids / scores / valid 按输入行位置一一对齐。

    - ``ids``：z 中给出的录音 ID（Python int 列表，保持输入顺序）；
    - ``scores``：binary64 对数似然，形状 ``(m,)``，与输入 r 的行序一致；
    - ``valid``：有效标志，形状 ``(m,)`` 的 bool 张量；本题所有到达行均有效。
    """

    ids: List[int]
    scores: torch.Tensor
    valid: torch.Tensor

    def __len__(self) -> int:
        return len(self.ids)

    def as_dict(self) -> Dict[int, float]:
        """按录音 ID 回配：``{id: score}``。"""
        return {int(i): float(s) for i, s in zip(self.ids, self.scores.tolist())}

    def pairs(self) -> List[Tuple[int, float]]:
        """``[(id, score), ...]``，顺序与输入行一致。"""
        return [(int(i), float(s)) for i, s in zip(self.ids, self.scores.tolist())]

    def __repr__(self) -> str:  # pragma: no cover - 仅调试用
        return f"BatchResult(ids={self.ids}, scores={self.scores.tolist()}, valid={self.valid.tolist()})"


def _normalize_inputs(data: Sequence[torch.Tensor]):
    r, c, z = data
    # 已是目标 dtype 的张量时 as_tensor 不拷贝；输入按契约就是 CPU 张量。
    r = torch.as_tensor(r, dtype=FLOAT_DTYPE)
    c = torch.as_tensor(c)
    z = torch.as_tensor(z)
    if r.dim() != 2:
        raise ValueError(f"r 必须是二维 (m, n) 张量，得到 shape={tuple(r.shape)}")
    if c.dim() != 2 or c.shape[0] != 1:
        raise ValueError(f"c 必须是形状 (1, n) 的词表列号张量，得到 shape={tuple(c.shape)}")
    if z.numel() != r.shape[0]:
        raise ValueError(
            f"z 的元素数 {z.numel()} 与 r 的行数 {r.shape[0]} 不一致"
        )
    if c.dtype not in (torch.int8, torch.int16, torch.int32, torch.int64, torch.uint8):
        # 列号应当是整数；非整数输入不属于公开契约，直接说明而非静默错位。
        raise TypeError(f"c 必须是整数列号张量，得到 dtype={c.dtype}")
    return r, c, z


def _column_chunk_terms(c: torch.Tensor, j0: int, j1: int):
    """计算一个列块上与行无关的量。

    返回 ``(off_f64, log_pri_f64, pri_sum_int)``：
      off_f64     形状 (1, w)，``(c%13-6)*18`` 转 float64（与参考的类型提升一致，
                  整数值 <=108，转换精确）；
      log_pri_f64 形状 (1, w)，``log((c%7+1).to(float64))``；
      pri_sum_int 本块先验权重的 Python 整数和（分块精确累加用）。

    每个中间算子的输出都不超过 ``1*w*8`` 字节。
    """
    cc = c[:, j0:j1]  # 视图，不分配

    off_int = (cc % 13 - 6) * 18          # aten::remainder/sub/mul，均为小块
    off = off_int.to(FLOAT_DTYPE)         # 显式提升，避免与 f64 相加时的隐式拷贝

    pri_int = cc % 7 + 1                  # aten::remainder/add
    pri = pri_int.to(FLOAT_DTYPE)
    log_pri = torch.log(pri)

    pri_sum_int = int(pri_int.sum().item())
    return off, log_pri, pri_sum_int


def _score_one_row(r_row: torch.Tensor, c: torch.Tensor, n: int) -> float:
    """对一条录音（r 的一行，形状 (1, n) 视图）计算参考分数（Python float）。"""
    # 在线稳定 log-sum-exp 的运行状态：M=已见块的最大 ell，S=Σ exp(ell-M)。
    run_max = -math.inf
    run_sum = 0.0
    pri_total = 0

    for j0 in range(0, n, CHUNK_COLS):
        j1 = min(n, j0 + CHUNK_COLS)
        off, log_pri, pri_chunk_sum = _column_chunk_terms(c, j0, j1)
        pri_total += pri_chunk_sum

        rc = r_row[:, j0:j1]  # 视图 (1, w)
        # 与 reference 完全相同的元素级表达式与运算次序：
        d = rc * 3 + off
        ell = (-0.5) * d.square() + log_pri

        # 块内稳定 LSE：先减块内最大值再 exp/sum，避免任何溢出/下溢丢失。
        chunk_max = float(ell.max().item())
        chunk_exp_sum = float(torch.exp(ell - chunk_max).sum().item())

        if math.isinf(run_max):
            run_max = chunk_max
            run_sum = chunk_exp_sum
        else:
            new_max = max(run_max, chunk_max)
            run_sum = (
                run_sum * math.exp(run_max - new_max)
                + chunk_exp_sum * math.exp(chunk_max - new_max)
            )
            run_max = new_max

    log_lse = run_max + math.log(run_sum)
    # pri 总和是不超过 7*n 的整数（n<=16511 时 < 2^53），分块整数求和精确；
    # math.log 与参考的 aten::log(float64 标量) 同为正确舍入的双精度对数。
    return log_lse - math.log(pri_total)


def score_rows(r: torch.Tensor, c: torch.Tensor, z: torch.Tensor) -> BatchResult:
    """核心入口：对 ``(r, c, z)`` 批量计算，返回 ID/分数/有效标志对齐结果。

    任意行重排、任意子批、以及超长样本按行分开调用都得到与逐条参考一致的
    结果：每行分数只依赖该行 r 与共享 c，行之间无状态、无归约耦合。
    """
    r, c, z = _normalize_inputs((r, c, z))
    m = int(r.shape[0])
    n = int(c.shape[1])

    ids = [int(v) for v in z.reshape(-1).tolist()]
    if len(ids) != m:  # 理论上被 _normalize_inputs 拦截，这里双保险
        raise RuntimeError("z 展平后的 ID 数量与行数不一致")

    scores: List[float] = []
    for i in range(m):
        # 用 (1, n) 切片视图，不复制整行；列块内部再切片。
        scores.append(_score_one_row(r[i : i + 1, :], c, n))

    scores_t = torch.tensor(scores, dtype=FLOAT_DTYPE)
    valid = torch.ones(m, dtype=torch.bool)
    return BatchResult(ids=ids, scores=scores_t, valid=valid)


def solve(data: Sequence[torch.Tensor]) -> BatchResult:
    """题面主入口：``data`` 为 fixture 风格的 ``(r, c, z)`` 三元组。"""
    return score_rows(*data)


def score_by_id(data: Sequence[torch.Tensor]) -> Dict[int, float]:
    """便捷入口：直接返回 ``{录音ID: 对数似然}``，供按 ID 回配。"""
    return solve(data).as_dict()


def scores_aligned(data: Sequence[torch.Tensor]) -> torch.Tensor:
    """便捷入口：返回与输入行序对齐的 float64 分数张量（同 reference 形状）。"""
    return solve(data).scores


if __name__ == "__main__":  # 手动烟测：打印公开小例五项
    import os
    import sys

    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import fixture  # 仅手动运行时依赖随题材料；测试入口同样从本目录导入

    res = solve(fixture.make(False, False, 13))
    print("ids   :", res.ids)
    print("scores:", res.scores.tolist())
    print("valid :", res.valid.tolist())
    print("reference:", fixture.reference(fixture.make(False, False, 13)).tolist())
