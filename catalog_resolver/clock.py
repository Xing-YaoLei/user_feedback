"""Clock abstractions.

Resolution and catalog publishing depend on a clock so that tests can use a
deterministic, controllable time source instead of wall-clock time.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Protocol, runtime_checkable


@runtime_checkable
class Clock(Protocol):
    """Source of the current time."""

    def now(self) -> datetime:
        """Return the current time (must be timezone-aware)."""


@dataclass(frozen=True)
class SystemClock:
    """Clock backed by the system UTC clock."""

    def now(self) -> datetime:
        return datetime.now(timezone.utc)


@dataclass
class ManualClock:
    """Controllable clock for tests and replay scenarios."""

    current: datetime

    def __post_init__(self) -> None:
        if self.current.tzinfo is None:
            raise ValueError("ManualClock requires a timezone-aware datetime")

    def now(self) -> datetime:
        return self.current

    def advance(self, **kwargs: float) -> "ManualClock":
        """Move the clock forward, e.g. ``advance(seconds=5)``."""
        self.current = self.current + timedelta(**kwargs)
        return self
