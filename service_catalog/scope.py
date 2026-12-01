"""Service prefixes and validity windows with chain-safe containment rules.

Prefixes are hierarchical *segment* paths separated by ``.`` or ``/``.  Segment
boundary matching is deliberate: the prefix ``pay.`` covers ``pay.refund`` but
**not** ``payment`` (the latter is a different first segment).
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import datetime

from .clock import UTC, as_datetime

_SEGMENT_SPLIT = re.compile(r"[./]+")


@dataclass(frozen=True)
class Prefix:
    """An immutable service prefix such as ``"pay.refund."``."""

    value: str

    def __post_init__(self) -> None:
        if not isinstance(self.value, str):
            raise TypeError("服务前缀必须是字符串")
        object.__setattr__(self, "value", self.value.strip())

    @property
    def segments(self) -> tuple[str, ...]:
        """Hierarchical segments, ignoring empty segments from trailing slashes."""
        return tuple(seg for seg in _SEGMENT_SPLIT.split(self.value) if seg)

    def contains(self, other: "Prefix | str") -> bool:
        """Return ``True`` if ``other`` is this prefix or a narrower one.

        ``Prefix("pay.").contains("pay.refund.retry")`` -> ``True``
        ``Prefix("pay.").contains("payment")``        -> ``False``
        """
        other_prefix = other if isinstance(other, Prefix) else Prefix(other)
        mine = self.segments
        theirs = other_prefix.segments
        if len(theirs) < len(mine):
            return False
        return theirs[: len(mine)] == mine

    def is_within(self, other: "Prefix | str") -> bool:
        """Inverse of :meth:`contains`."""
        other_prefix = other if isinstance(other, Prefix) else Prefix(other)
        return other_prefix.contains(self)

    def depth(self) -> int:
        return len(self.segments)

    def __str__(self) -> str:
        return self.value

    def __eq__(self, other: object) -> bool:
        if isinstance(other, Prefix):
            return self.segments == other.segments
        if isinstance(other, str):
            return self.segments == Prefix(other).segments
        return NotImplemented

    def __hash__(self) -> int:
        return hash(self.segments)


@dataclass(frozen=True)
class TimeWindow:
    """Half-open interval ``[start, end)``; either bound may be ``None``.

    ``None`` means "unbounded" on that side.  Half-open semantics make boundary
    behaviour exact: at ``end`` the window no longer contains the instant.
    """

    start: datetime | None = None
    end: datetime | None = None

    def __post_init__(self) -> None:
        start = as_datetime(self.start) if self.start is not None else None
        end = as_datetime(self.end) if self.end is not None else None
        if start is not None and end is not None and start >= end:
            from .errors import InvalidInterval

            raise InvalidInterval(f"有效期起点必须早于终点: {start!r} >= {end!r}")
        object.__setattr__(self, "start", start)
        object.__setattr__(self, "end", end)

    def contains(self, instant: datetime | str) -> bool:
        """Whether ``instant`` falls inside this window."""
        at = as_datetime(instant)
        assert at is not None
        if self.start is not None and at < self.start:
            return False
        if self.end is not None and at >= self.end:
            return False
        return True

    def contains_window(self, other: "TimeWindow") -> bool:
        """Whether ``other`` is fully inside this window (equal allowed)."""
        if other.start is None:
            if self.start is not None:
                return False
        elif self.start is not None and other.start < self.start:
            return False
        if other.end is None:
            if self.end is not None:
                return False
        elif self.end is not None and other.end > self.end:
            return False
        return True

    def intersect(self, other: "TimeWindow") -> "TimeWindow":
        """Intersection of two windows (the tightest common bounds)."""
        starts = [w.start for w in (self, other) if w.start is not None]
        ends = [w.end for w in (self, other) if w.end is not None]
        return TimeWindow(
            start=max(starts) if starts else None,
            end=min(ends) if ends else None,
        )

    def describe(self) -> str:
        start = self.start.isoformat() if self.start else "-∞"
        end = self.end.isoformat() if self.end else "+∞"
        return f"[{start}, {end})"


def intersect_windows(windows: list[TimeWindow]) -> TimeWindow:
    """Intersect a whole chain of windows."""
    result = TimeWindow()
    for window in windows:
        result = result.intersect(window)
    return result


def requested_window_within(requested: TimeWindow, allowed: TimeWindow) -> bool:
    """Check the *explicitly supplied* bounds of ``requested`` against ``allowed``.

    A ``None`` bound on the request means the caller adds no restriction on that
    side (e.g. a registration without ``valid_until``); the chain's bound still
    takes effect through :func:`intersect_windows` when effective liveness is
    evaluated.  Only finite bounds the caller actually asked for are enforced
    here, so an open-ended registration is not rejected merely because an
    ancestor delegation has a finite end.
    """
    if requested.start is not None:
        if allowed.start is not None and requested.start < allowed.start:
            return False
    if requested.end is not None:
        if allowed.end is not None and requested.end > allowed.end:
            return False
    return True


def ensure_utc(value: datetime | None) -> datetime | None:
    return as_datetime(value) if value is not None else None


__all__ = ["Prefix", "TimeWindow", "intersect_windows", "UTC"]
