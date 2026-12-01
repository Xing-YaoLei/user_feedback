"""时钟抽象。

调度逻辑只依赖 :meth:`Clock.now` 返回的单调递增秒数（测试中用
:class:`FakeClock` 可控推进，生产环境用 :class:`SystemClock`）。
时钟值只用于计算“某个地址的下一次等待时点”，不依赖真实日历，
因此整套调度可以在测试里零睡眠、可重复地跑完。
"""

from __future__ import annotations

import time
from typing import Protocol


class Clock(Protocol):
    """可读当前时间（秒，任意单调起点）的时钟协议。"""

    def now(self) -> float:
        """返回当前时钟读数。"""


class SystemClock:
    """基于 :func:`time.monotonic` 的真实时钟，不会受系统时间回拨影响。"""

    def now(self) -> float:
        return time.monotonic()


class FakeClock:
    """可控时钟：初始为固定值，只有显式调用 :meth:`advance` 才前进。

    测试与演示用它把“等待 10 秒 / 30 秒”压缩成一次确定性的
    ``clock.advance(...)``，断言结果与执行快慢无关。
    """

    def __init__(self, start: float = 0.0) -> None:
        self._t = float(start)

    def now(self) -> float:
        return self._t

    def advance(self, seconds: float) -> float:
        """把时钟向前推进 ``seconds`` 秒并返回新读数。"""
        seconds = float(seconds)
        if seconds < 0:
            raise ValueError("FakeClock 只能向前推进")
        self._t += seconds
        return self._t

    def set(self, value: float) -> None:
        """直接设置时钟读数（不允许回退）。"""
        value = float(value)
        if value < self._t:
            raise ValueError(f"不能把 FakeClock 从 {self._t:g} 回退到 {value:g}")
        self._t = value


def advance_or_wait(clock: Clock, seconds: float) -> None:
    """把驱动循环的等待落到时钟上。

    若时钟自带 ``advance``（如 :class:`FakeClock`），直接快进；
    否则视为真实时钟，调用 :func:`time.sleep` 等待。
    """
    seconds = max(0.0, float(seconds))
    advance = getattr(clock, "advance", None)
    if callable(advance):
        advance(seconds)
    elif seconds > 0:
        time.sleep(seconds)
