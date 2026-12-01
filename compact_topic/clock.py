"""时钟抽象。

模块不直接读取系统时间，而是依赖 :class:`Clock` 协议。测试中使用
:class:`FakeClock` 让“长期离线”变得可控、可重复。
"""

from __future__ import annotations

import time
from typing import Protocol, runtime_checkable


@runtime_checkable
class Clock(Protocol):
    """单调递增的时间源（单位由使用方约定，测试里用任意数值即可）。"""

    def now(self) -> float:
        """返回当前时间。"""


class SystemClock:
    """基于 :func:`time.monotonic` 的真实时钟。"""

    def now(self) -> float:
        return time.monotonic()


class FakeClock:
    """测试用可控时钟：时间只会在显式调用 :meth:`advance` 时前进。"""

    def __init__(self, start: float = 0.0) -> None:
        self._now = float(start)

    def now(self) -> float:
        return self._now

    def advance(self, seconds: float) -> float:
        """把时钟向前拨 ``seconds``，返回拨动后的时间。"""
        if seconds < 0:
            raise ValueError("FakeClock 不能回拨")
        self._now += float(seconds)
        return self._now

    def set(self, value: float) -> None:
        """直接设置当前时间（只能向前）。"""
        if value < self._now:
            raise ValueError("FakeClock 不能回拨")
        self._now = float(value)
