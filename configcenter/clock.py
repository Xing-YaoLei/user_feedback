"""Injectable clock used for ordering snapshots and stamping approvals."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Callable, Union

TimeSource = Callable[[], datetime]


def default_clock() -> datetime:
    return datetime.now(timezone.utc)


class ManualClock:
    """A deterministic clock for tests and auditable replays."""

    def __init__(self, start: Union[datetime, str] = "2026-01-01T00:00:00+00:00"):
        if isinstance(start, str):
            start = datetime.fromisoformat(start)
        if start.tzinfo is None:
            start = start.replace(tzinfo=timezone.utc)
        self._now = start.astimezone(timezone.utc)

    def __call__(self) -> datetime:
        return self._now

    def now(self) -> datetime:
        return self._now

    def advance(self, seconds: float) -> datetime:
        self._now = self._now + timedelta(seconds=seconds)
        return self._now

    def set(self, moment: Union[datetime, str]) -> datetime:
        if isinstance(moment, str):
            moment = datetime.fromisoformat(moment)
        if moment.tzinfo is None:
            moment = moment.replace(tzinfo=timezone.utc)
        self._now = moment.astimezone(timezone.utc)
        return self._now


def resolve_clock(clock: Union[TimeSource, None]) -> TimeSource:
    return default_clock if clock is None else clock


def format_timestamp(moment: datetime) -> str:
    return moment.astimezone(timezone.utc).isoformat(timespec="microseconds").replace(
        "+00:00", "Z"
    )
