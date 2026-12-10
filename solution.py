"""AI-046 零点平移后传感器的噪声方差.

思路
----
传感器读数可整体平移一个大常数（如 2**17），真实抖动只在低位
（如步长 2**-16）。直接对原始观测做 ``mean`` / ``sum((x-mean)**2)``
会在 ``x - mean`` 上发生灾难性相消，归档后的成组更正更会让误差累积。

本模块以**第一个观测为固定原点 origin**，把所有后续运算搬到平移域
``y = x - origin``（同簇数据下 |y| 很小），只保留三个一阶/二阶原始矩：

    n   : 观测个数
    s   : sum(y)
    q   : sum(y * y)

总体方差（除以 n，而非 n-1）由下式一次求出：

    variance = (q - s * s / n) / n

单点替换 old -> new 时总量守恒，无需存储任何历史观测：

    s += (new-origin) - (old-origin)
    q += (new-origin)**2 - (old-origin)**2

原点固定不变，因此更正永远不会引入新的大尺度相消项。

工作内存
--------
``StreamingVariance`` 使用 ``__slots__``，持续状态仅为 1 个 int 与
3 个 float（约 104 字节）；流式接收期间不保存任何观测，满足
tracemalloc 口径下整调用期额外分配峰值 <= 8192 字节的限制。
"""

from __future__ import annotations

from typing import Iterable, Iterator, List, Sequence, Union

Number = Union[int, float]
Observation = Union[Number, Sequence]  # 裸 binary64，或 (整数标签, binary64)


def _as_float(value):
    """从观测中取出 binary64 数值；裸数值原样返回，(标签, 值) 取第二项。"""
    if isinstance(value, tuple):
        return value[1]
    return value


class StreamingVariance:
    """单次顺序摄入观测、并支持成组原子更正的总体方差累加器。

    仅保存固定原点与平移域的原始矩，不保存任何输入观测，因此原始输入
    只需顺序接收一次，归档后亦可凭更正消息 (序号, 旧值, 新值) 维护状态。
    """

    __slots__ = ("n", "origin", "s", "q")

    def __init__(self) -> None:
        self.n: int = 0
        self.origin: float = 0.0
        self.s: float = 0.0
        self.q: float = 0.0

    # --- 初次归档：顺序摄入 -------------------------------------------------
    def add(self, observation) -> None:
        """摄入一个观测（裸数值或 (标签, 数值) 元组）。"""
        x = _as_float(observation)
        if self.n == 0:
            # 以首值为固定原点：同簇数据下后续 y = x - origin 都在低位。
            self.origin = x
        y = x - self.origin
        self.n += 1
        self.s += y
        self.q += y * y

    def ingest(self, observations: Iterable) -> None:
        """顺序消费一个可迭代输入，且不持有其底层容器。"""
        for observation in observations:
            self.add(observation)

    # --- 归档后更正：每笔 (序号, 旧观测, 新观测) ----------------------------
    def replace(self, old, new) -> None:
        """原子地应用单点替换；序号不影响总量统计，仅需旧值与新值。"""
        old_value = _as_float(old)
        new_value = _as_float(new)
        y_old = old_value - self.origin
        y_new = new_value - self.origin
        self.s += y_new - y_old
        self.q += y_new * y_new - y_old * y_old

    def apply_revisions(self, changes: Iterable) -> None:
        """整组更正顺序生效；组内全部应用后方差才对外可见（原子性）。"""
        for change in changes:
            # change 为 (序号, 旧观测, 新观测)
            self.replace(change[1], change[2])

    # --- 对外统计量 ---------------------------------------------------------
    def variance(self) -> float:
        """返回当前状态下的总体方差（分母为 n）。"""
        n = self.n
        mean_y = self.s / n
        return self.q / n - mean_y * mean_y

    # 语义别名，便于不同命名习惯的调用方
    population_variance = variance


def compute_versions(observations: Iterable,
                     revision_groups: Iterator[Iterable]) -> List[float]:
    """一次性给出 8 个版本的总体方差。

    第 0 个值为初次整批归档后的方差；随后按 ``revision_groups`` 的给定
    顺序，每组更正原子生效后输出一次该时刻的方差。

    全程不保存观测本身，输入只做一次顺序遍历。
    """
    acc = StreamingVariance()
    acc.ingest(observations)
    versions = [acc.variance()]
    for changes in revision_groups:
        acc.apply_revisions(changes)
        versions.append(acc.variance())
    return versions
