"""Controllable clock adapters.

The catalog never calls :func:`datetime.now` directly: it depends on the
:class:`Clock` protocol.  Production code uses :class:`SystemClock`; tests and
demos use :class:`FakeClock` to make expiry / validity scenarios repeatable.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Protocol, runtime_checkable

UTC = timezone.utc


def as_datetime(value: datetime | str | None, *, default: datetime | None = None) -> datetime | None:
    """Coerce ``datetime`` / ISO-8601 string to a timezone-aware UTC datetime.

    Naive datetimes are interpreted as UTC.  ``None`` yields ``default``.
    """
    if value is None:
        return default
    if isinstance(value, datetime):
        dt = value
    elif isinstance(value, str):
        text = value.strip()
        if text.endswith("Z"):
            text = text[:-1] + "+00:00"
        dt = datetime.fromisoformat(text)
    else:  # pragma: no cover - defensive
        raise TypeError(f"不支持的时间类型: {type(value)!r}")
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


@runtime_checkable
class Clock(Protocol):
    """Anything that can answer "what is the current time?"."""

    def now(self) -> datetime: ...


class SystemClock:
    """Clock backed by the system wall clock (UTC)."""

    def now(self) -> datetime:
        return datetime.now(UTC)


class FakeClock:
    """A manually controlled clock for deterministic tests and demos.

    >>> clock = FakeClock("2026-01-01T00:00:00Z")
    >>> clock.now().year
    2026
    >>> clock.advance(days=1)
    datetime.datetime(2026, 1, 2, 0, 0, tzinfo=datetime.timezone.utc)
    """

    def __init__(self, now: datetime | str | None = None):
        self._now: datetime = as_datetime(  # type: ignore[assignment]
            now, default=datetime(2026, 1, 1, tzinfo=UTC)
        )

    def now(self) -> datetime:
        return self._now

    def advance(self, delta: timedelta | None = None, **kwargs: float | int) -> datetime:
        """Move the clock forward by ``delta`` or by ``timedelta(**kwargs)``."""
        step = delta if delta is not None else timedelta(**kwargs)  # type: ignore[arg-type]
        self._now += step
        return self._now

    def set(self, value: datetime | str) -> datetime:
        """Jump the clock to an absolute time."""
        self._now = as_datetime(value)  # type: ignore[assignment]
        return self._now

    def __call__(self) -> datetime:
        return self.now()
