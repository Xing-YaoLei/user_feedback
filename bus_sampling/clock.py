"""Controllable clocks.

The sampler never uses the clock to make a selection decision; timestamps are
recorded for observability only.  Tests and demos can therefore drive a
:class:`ManualClock` without affecting which events are delivered.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Protocol


class Clock(Protocol):
    def now(self) -> datetime:
        """Current instant, timezone aware."""


class SystemClock:
    """Wall clock, in UTC."""

    __slots__ = ()

    def now(self) -> datetime:
        return datetime.now(timezone.utc)


class ManualClock:
    """A clock that only moves when told to."""

    __slots__ = ("_now",)

    def __init__(self, start: datetime | None = None) -> None:
        if start is None:
            start = datetime(2026, 1, 1, tzinfo=timezone.utc)
        if start.tzinfo is None:
            raise ValueError("ManualClock start must be timezone aware")
        self._now = start

    def now(self) -> datetime:
        return self._now

    def advance(self, seconds: float = 0.0, **delta: float) -> datetime:
        """Move the clock forward by ``seconds`` plus any timedelta keyword."""
        self._now += timedelta(seconds=seconds, **delta)
        return self._now

    def set(self, instant: datetime) -> datetime:
        if instant.tzinfo is None:
            raise ValueError("ManualClock instant must be timezone aware")
        self._now = instant
        return self._now


def read(clock: Clock | None) -> datetime:
    """Read ``clock`` (or the system clock when omitted)."""
    if clock is None:
        return SystemClock().now()
    return clock.now()
