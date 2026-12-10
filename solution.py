"""AI-011 短片段尾部多出的一帧卷积 —— 参考实现。

题目要点
--------
1. 片段（ID）使用不同步长：stride = 2 + i % 2。
2. 尾部窗口不足 3 个有效时刻时没有输出：窗口 j 仅当 ``j + 3 <= length`` 成立。
3. 编码只能通过题设模型服务取得（``engine(bank, values) -> list[int]``），
   实际请求中的**标量逐项计数**，重复请求重复计费，**每批累计 ≤ 384**。
4. 同一批片段可按 ID 交错分块到达；凑齐窗口的那一块必须立刻返回新窗口，
   即使其它片段还没收完；计费额度按整批累计。

资源策略
--------
``fixture.reference`` 把每条片段补零到 ``max(n, 6)`` 再编码，于是每条片段
都按"整批最长片段"的额度计费：A=True,B=True 的批次实际只要 292 个标量，
补零后却要 (3·53 + 30·6) = 339 … 见下例：m=33,n=53 时补零总额可达 1749，
直接超出 384 的额度。本实现只编码**真实时刻**，每批累计等于各片段真实长度之和，
四种 make(A,B,seed) 组合的最坏情形为 292 ≤ 384。

窗口只用到 ``[0, length)`` 中的位置（stride=2/3 时最后被访问也仍是 ``length-1``
之前的时刻），补零位永不参与求和，所以去掉补零后逐项数值与参考完全一致。

分块模式下每块只编码本块新增的样本（每标量只计费一次，绝不重复请求），
并按绝对下标缓存已编码值，因此任意交错顺序下都能在凑齐窗口的那一块立即输出。
"""

from __future__ import annotations

import os
import sys
from typing import Callable, Dict, Iterable, List, Sequence, Tuple

# -I 会从 sys.path 移除脚本目录；题设 fixture.py 与本文件同目录，显式补回。
_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

# 模型端接受的时间位置总数上限（每批累计）。
MODEL_BUDGET = 384

Engine = Callable[[int, Sequence[int]], List[int]]


class BudgetExceeded(RuntimeError):
    """单批累计标量数超过模型端上限时抛出。"""


# --------------------------------------------------------------------------- #
# 模式服务接入
# --------------------------------------------------------------------------- #
def _default_engine() -> Engine:
    """取得题设模型服务。

    首选随题提供的 ``fixture.Meter``（题设模型接口的唯一权威定义）；
    fixture 不可用时回退到同一算式的本地副本，仅用于离线自测。
    """
    try:
        import fixture  # type: ignore

        return fixture.Meter()
    except Exception:  # pragma: no cover - fixture 一定随题提供
        import torch

        torch.set_num_threads(1)

        class _FallbackMeter:
            def __init__(self) -> None:
                self.lanes = 0

            def __call__(self, bank: int, values: Sequence[int]) -> List[int]:
                t = torch.as_tensor(values, dtype=torch.int64)
                self.lanes += t.numel()
                return ((t * 17 + bank * 31 + 19) % 257).tolist()

        return _FallbackMeter()


class Encoder:
    """包一层计费账本：逐标量累计，超额度立即报错而不是悄悄超支。"""

    def __init__(self, engine: Engine, budget: int = MODEL_BUDGET) -> None:
        self.engine = engine
        self.budget = budget
        self.spent = 0

    def code(self, bank: int, values: Sequence[int]) -> List[int]:
        values = list(values)
        if not values:
            return []
        cost = len(values)
        if self.spent + cost > self.budget:
            raise BudgetExceeded(
                f"本批累计 {self.spent + cost} 个标量，超过模型端上限 {self.budget}"
            )
        self.spent += cost
        return list(self.engine(bank, values))


def _resolve_engine(engine=None) -> Engine:
    return engine if engine is not None else _default_engine()


# --------------------------------------------------------------------------- #
# 片段几何（与题设输入结构一致）
# --------------------------------------------------------------------------- #
def fragment_length(n: int, i: int) -> int:
    """第 i 条片段的真实时刻数（fixture.reference 的 length 规则）。"""
    return n if i % 11 == 0 else 3 + i % 4


def fragment_values(n: int, i: int) -> List[int]:
    """第 i 条片段的原始样本序列（不含补零）。"""
    return [(j * 11 + i) % 67 for j in range(fragment_length(n, i))]


def fragment_stride(i: int) -> int:
    """第 i 条片段的窗口步长。"""
    return 2 + i % 2


def _window_starts(length: int, stride: int) -> range:
    """窗口起点：只保留能凑满 3 个有效时刻的起点（尾部不足 3 个就不输出）。"""
    return range(0, length - 2, stride)


# --------------------------------------------------------------------------- #
# 整批接口（对齐 fixture.reference）
# --------------------------------------------------------------------------- #
def reference(d: dict, engine=None) -> List[Tuple[int, List[int]]]:
    """整批一次算完。

    与 ``fixture.reference`` 逐项一致，但**不补零**：每条片段只编码真实时刻，
    因此每批计费 = 各片段真实长度之和，而不是"每条都按最长片段计费"。
    返回次序与 ``d["ids"]`` 一致。
    """
    enc = Encoder(_resolve_engine(engine))
    n = d["n"]
    out: List[Tuple[int, List[int]]] = []
    for i in d["ids"]:
        length = fragment_length(n, i)
        coded = enc.code(i % 2, fragment_values(n, i))
        stride = fragment_stride(i)
        out.append((i, [sum(coded[j : j + 3]) for j in _window_starts(length, stride)]))
    return out


batch = reference


# --------------------------------------------------------------------------- #
# 分块接口（对齐 fixture.chunk_oracle）
# --------------------------------------------------------------------------- #
class StreamDecoder:
    """按 ID 交错到达的分块解码器。

    每块 ``push(id, pos, samples, end)`` 只编码本块新增样本一次，
    并立即返回该块新凑齐的窗口值（顺序即窗口起点升序），
    其它片段尚未收完也不影响本次返回。
    """

    def __init__(self, engine=None, budget: int = MODEL_BUDGET) -> None:
        self.enc = Encoder(_resolve_engine(engine), budget)
        # 按绝对下标缓存已编码值：块的"起始偏移"决定落点，
        # 因此任意交错顺序、任意分块边界都不会错位。
        self._coded: Dict[int, Dict[int, int]] = {}
        self._length: Dict[int, int] = {}

    def push(
        self,
        fid: int,
        pos: int,
        samples: Sequence[int],
        end: bool = False,
    ) -> Tuple[int, List[int]]:
        # 每块只编码本块新增样本一次（每标量只计费一次，不重复请求）。
        coded = self.enc.code(fid % 2, samples)

        buf = self._coded.setdefault(fid, {})
        for off, v in enumerate(coded):
            buf[pos + off] = v
        prev_len = self._length.get(fid, 0)
        new_len = max(prev_len, pos + len(coded))
        self._length[fid] = new_len

        # 与 fixture.chunk_oracle 的过滤条件逐字等价：
        #   窗口起点 j 落在 step 的格点上，且 pos < j + 3 <= 当前总长
        # 于是每块只返回**本块新凑齐**的窗口（顺序为起点升序），
        # 其他片段尚未收完也不影响本次返回。
        stride = fragment_stride(fid)
        j = -((2 - pos) // stride) * stride  # ceil((pos - 2) / stride) * stride
        if j < 0:
            j = 0
        out: List[int] = []
        while j + 3 <= new_len:
            out.append(buf[j] + buf[j + 1] + buf[j + 2])
            j += stride
        return fid, out


def decode_fragments(fragments: Iterable[Sequence], engine=None) -> List[List]:
    """消费 ``(id, pos, chunk, end)`` 流，逐块返回 ``[id, 新增窗口]``。

    每个输入块对应一条输出记录（即使新增窗口为空也照常返回），
    与 ``fixture.chunk_oracle`` 的记录一一对齐。
    """
    dec = StreamDecoder(engine)
    records: List[List] = []
    for fid, pos, chunk, end in fragments:
        _, out = dec.push(fid, pos, chunk, end)
        records.append([fid, out])
    return records


def chunk_oracle(d: dict, seed=None, engine=None, fragments: Iterable[Sequence] = None) -> List[List]:
    """分块接口的 drop-in 版本。

    支持三种调用方式：

    * ``chunk_oracle(d, seed)``              —— 与 fixture.chunk_oracle 同签名
    * ``chunk_oracle(d, seed, engine)``      —— 指定模型服务（计费可被外部观测）
    * ``chunk_oracle(d, engine=engine)``     —— 第二个位置参数传 engine 也认
    """
    if callable(seed) and engine is None:
        engine, seed = seed, None
    if fragments is None:
        import fixture  # type: ignore

        if seed is None:
            seed = d.get("seed", 0)
        fragments = fixture.fragments(d, seed)
    return decode_fragments(fragments, engine=engine)


stream = chunk_oracle


__all__ = [
    "MODEL_BUDGET",
    "BudgetExceeded",
    "Encoder",
    "StreamDecoder",
    "reference",
    "batch",
    "chunk_oracle",
    "stream",
    "decode_fragments",
    "fragment_length",
    "fragment_values",
    "fragment_stride",
]
