"""可控时钟与读者租约。

测试与演示可以注入 :class:`FakeClock`，用“推进时钟 / 到期”的方式
确定性地覆盖“旧版本读者持有块、租约到期释放”的交错情形，而不需要
真实等待。
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Protocol


class Clock(Protocol):
    """时钟协议：返回单调递增的当前时间（秒）。"""

    def now(self) -> float: ...


@dataclass(slots=True)
class SystemClock:
    """基于 :func:`time.monotonic` 的真实时钟。"""

    def now(self) -> float:
        return time.monotonic()


class FakeClock:
    """测试用可控时钟，初始时间由 ``start`` 给出（默认 0）。

    只能通过 :meth:`advance` 向前推进，或用 :meth:`set` 直接设定。
    """

    def __init__(self, start: float = 0.0) -> None:
        self.current: float = float(start)

    def now(self) -> float:
        return self.current

    def advance(self, seconds: float) -> float:
        if seconds < 0:
            raise ValueError("FakeClock 只能向前推进")
        self.current += float(seconds)
        return self.current

    def set(self, value: float) -> float:
        self.current = float(value)
        return self.current
