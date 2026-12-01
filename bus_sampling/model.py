"""Value objects exchanged with the bus and the subscriber.

The window keeps only :class:`~bus_sampling.model.Sample`-sized state for the
events that currently hold a seat.  Full payloads are therefore never
accumulated for the whole window.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from enum import Enum
from typing import Any


class Seat(str, Enum):
    """How an event earned its place in the window."""

    RESERVED = "reserved"
    """The event holds one of its category's guaranteed seats."""

    COMPETITIVE = "competitive"
    """The event won a leftover seat in the global competition."""


@dataclass(frozen=True, slots=True)
class Event:
    """One report observed on the bus.

    Re-reporting the same ``event_id`` is allowed and is treated as the same
    event, provided ``category`` and ``identity`` are unchanged.  ``identity``
    names the source object (for example a node or a probe); it defaults to the
    event id, so callers that do not need it can omit it.

    ``payload`` is opaque to the sampler.  It is retained only while the event
    holds a seat and is handed back verbatim in the delivery.
    """

    event_id: str
    category: str
    identity: str | None = None
    payload: Any = None

    def __post_init__(self) -> None:
        if not isinstance(self.event_id, str) or not self.event_id:
            raise ValueError("event_id must be a non-empty string")
        if not isinstance(self.category, str) or not self.category:
            raise ValueError("category must be a non-empty string")
        if self.identity is None:
            object.__setattr__(self, "identity", self.event_id)
        elif not isinstance(self.identity, str):
            raise TypeError("identity must be a string or None")


@dataclass(frozen=True, slots=True)
class Sample:
    """A delivered event, including the stable ranking that selected it."""

    event_id: str
    category: str
    identity: str
    rank_key: str
    seat: Seat
    payload: Any = None


@dataclass(frozen=True, slots=True)
class ReportResult:
    """Outcome of a single :meth:`SamplingWindow.report` call.

    ``selected`` is provisional until the window is sealed: a later event with
    a better rank can still take the seat away.
    """

    event_id: str
    category: str
    duplicate: bool
    selected: bool
    seat: Seat | None
    received_at: datetime


@dataclass(frozen=True, slots=True)
class Delivery:
    """The final, order-independent sample list for one sealed window."""

    window_id: str
    samples: tuple[Sample, ...]
    sealed_at: datetime
    total_seats: int

    @property
    def event_ids(self) -> tuple[str, ...]:
        """The delivered names, in the same order as :attr:`samples`."""
        return tuple(sample.event_id for sample in self.samples)

    @property
    def reserved_count(self) -> int:
        return sum(1 for sample in self.samples if sample.seat is Seat.RESERVED)

    @property
    def competitive_count(self) -> int:
        return sum(
            1 for sample in self.samples if sample.seat is Seat.COMPETITIVE
        )


@dataclass(frozen=True, slots=True)
class WindowStats:
    """Cheap operational counters for one window."""

    window_id: str
    distinct_events: int
    duplicate_reports: int
    selected_samples: int
    retained_payloads: int
    reserved_seats: int
    competitive_seats: int
    free_seats: int
    sealed: bool
