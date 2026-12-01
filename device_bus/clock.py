"""时钟抽象。

测试与可重复验证使用 ``VirtualClock``（时间只能显式推进）；真实运行环境可
使用 ``SystemClock``。总线只依赖 ``Clock`` 协议，因此调用方可以给定时钟来
核对每一次释放发生的时刻与顺序。
"""

from __future__ import annotations

import time
from typing import Protocol, runtime_checkable


@runtime_checkable
class Clock(Protocol):
    """总线需要的最小时钟接口。"""

    def now(self) -> float:
        """返回当前时钟读数（单调含义由具体实现保证）。"""
        ...


class VirtualClock:
    """可控的虚拟时钟。

    时间只能通过 :meth:`advance` 显式向前推进，不会自己走动，因此测试可以
    精确安排"同一时刻发生的多条消息"以及"窗口到期"等情形。
    """

    def __init__(self, start: float = 0.0) -> None:
        if start < 0:
            raise ValueError("虚拟时钟起点不能为负数")
        self._now = float(start)

    def now(self) -> float:
        return self._now

    def advance(self, seconds: float) -> float:
        """把时钟向前拨动 ``seconds`` 秒并返回拨动后的读数。

        不允许把时钟往回拨，避免出现"已经到期的窗口重新变回未到期"这种
        不可复现的状态。
        """

        if seconds < 0:
            raise ValueError("虚拟时钟只能向前推进")
        self._now += float(seconds)
        return self._now


class SystemClock:
    """基于 :func:`time.monotonic` 的真实时钟，供非测试场景使用。"""

    def now(self) -> float:
        return time.monotonic()
