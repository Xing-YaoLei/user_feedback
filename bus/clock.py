"""可注入时钟：生产用系统时钟，测试用手动时钟。"""
from __future__ import annotations

import time
from typing import Protocol


class Clock(Protocol):
    def now(self) -> float:
        """返回单调递增的秒数。"""
        ...


class SystemClock:
    """基于 time.monotonic 的真实时钟。"""

    def now(self) -> float:
        return time.monotonic()


class ManualClock:
    """测试用的手动时钟，只能显式推进。"""

    def __init__(self, start: float = 0.0) -> None:
        self._now = float(start)

    def now(self) -> float:
        return self._now

    def advance(self, seconds: float) -> None:
        if seconds < 0:
            raise ValueError("时钟不能倒退")
        self._now += seconds
