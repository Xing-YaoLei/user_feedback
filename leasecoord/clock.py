"""Controllable clock used by the deterministic coordination simulation.

The whole protocol is written against the :class:`Clock` protocol so that
production code can use :func:`time.monotonic` while tests and the scenario
drive time explicitly with :class:`VirtualClock`.
"""

from __future__ import annotations

from typing import Protocol


class Clock(Protocol):
    """Minimal clock interface: ``now()`` returns monotonic-ish seconds."""

    def now(self) -> float:
        """Current time in seconds (arbitrary, monotonic unit)."""
        ...


class VirtualClock:
    """A clock whose time only moves when the caller advances it.

    Time is a plain float measured in seconds.  Integer-second steps are used
    by the bundled scenario so deadline boundaries are represented exactly.
    """

    def __init__(self, start: float = 0.0) -> None:
        self._now = float(start)

    def now(self) -> float:
        return self._now

    def advance(self, seconds: float) -> float:
        """Move the clock forward by ``seconds`` and return the new time."""
        seconds = float(seconds)
        if seconds < 0:
            raise ValueError("VirtualClock cannot move backwards")
        self._now += seconds
        return self._now

    def advance_to(self, moment: float) -> float:
        """Move the clock to an absolute moment (must not go backwards)."""
        moment = float(moment)
        if moment < self._now:
            raise ValueError(
                f"cannot advance clock from {self._now:g} to {moment:g}"
            )
        self._now = moment
        return self._now
