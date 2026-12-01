"""Clock abstractions.

The negative cache TTL and the query deadline are both driven by a clock so
that every time-dependent behaviour can be exercised deterministically in
tests without sleeping.
"""

from __future__ import annotations

import time
from typing import Protocol


class Clock(Protocol):
    """Minimal clock protocol: ``now()`` returns a monotonic-ish seconds value."""

    def now(self) -> float: ...


class SystemClock:
    """Clock backed by :func:`time.monotonic` for production use."""

    def now(self) -> float:
        return time.monotonic()


class FakeClock:
    """Manually controlled clock for repeatable tests and simulations."""

    def __init__(self, now: float = 0.0) -> None:
        self._now = float(now)

    def now(self) -> float:
        return self._now

    def advance(self, seconds: float) -> float:
        """Advance the clock by ``seconds`` (must be non-negative)."""
        seconds = float(seconds)
        if seconds < 0:
            raise ValueError("cannot move the fake clock backwards with advance()")
        self._now += seconds
        return self._now

    def set(self, value: float) -> float:
        """Set the clock to an absolute value."""
        self._now = float(value)
        return self._now
