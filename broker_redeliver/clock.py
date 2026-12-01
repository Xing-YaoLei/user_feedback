"""可控时钟。

生产环境使用 :class:`SystemClock`（UTC）；测试与演示使用
:class:`ControllableClock`，可以固定时间、推进时间，用于覆盖自动重试 TTL 等
与时间相关的判定，保证测试可重复。
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Protocol


class Clock(Protocol):
    """时钟端口：返回带时区的当前时间。"""

    def now(self) -> datetime:
        ...


class SystemClock:
    """读取系统 UTC 时钟。"""

    def now(self) -> datetime:
        return datetime.now(timezone.utc)


class ControllableClock:
    """可手动推进的时钟，初始值固定，保证断言可重复。"""

    def __init__(self, start: datetime | None = None) -> None:
        if start is None:
            start = datetime(2026, 12, 2, 10, 0, 0, tzinfo=timezone.utc)
        if start.tzinfo is None:
            start = start.replace(tzinfo=timezone.utc)
        self._current = start

    def now(self) -> datetime:
        return self._current

    def advance(
        self,
        seconds: float = 0,
        *,
        minutes: float = 0,
        hours: float = 0,
        days: float = 0,
    ) -> datetime:
        """把时钟向前推进指定时长，返回推进后的时间。"""
        self._current += timedelta(
            seconds=seconds, minutes=minutes, hours=hours, days=days
        )
        return self._current

    def set(self, value: datetime) -> None:
        """直接设置当前时间。"""
        if value.tzinfo is None:
            value = value.replace(tzinfo=timezone.utc)
        self._current = value
