"""Bus-side sampling for a diagnostic consumer.

Public entry points
-------------------
``SamplingSubscription``
    Create a subscription (validates the reserved quota), open windows, report
    events and seal a window; the sealed delivery goes to the subscriber.
``SamplingWindow``
    One window's accumulator, usable on its own.
``SubscriptionConfig``
    Total seats, per-category reservations and the seed.
``Event`` / ``Sample`` / ``Delivery``
    The values that cross the boundary.
``InMemoryBus``
    A local adapter with explicit batching, for tests and demos.

See ``README.md`` for a worked example and ``python3 -m bus_sampling`` for a
runnable one.
"""

from .clock import Clock, ManualClock, SystemClock
from .config import DEFAULT_TOTAL_SEATS, SubscriptionConfig
from .errors import (
    ConflictingReportError,
    QuotaError,
    SamplingError,
    UnknownCategoryError,
    UnknownWindowError,
    WindowClosedError,
)
from .hashing import event_fingerprint, rank_key
from .model import Delivery, Event, ReportResult, Sample, Seat, WindowStats
from .subscriber import CollectingSubscriber, JsonLinesSink, Subscriber
from .subscription import InMemoryBus, SamplingSubscription
from .window import SamplingWindow

__all__ = [
    "DEFAULT_TOTAL_SEATS",
    "Clock",
    "CollectingSubscriber",
    "ConflictingReportError",
    "Delivery",
    "Event",
    "InMemoryBus",
    "JsonLinesSink",
    "ManualClock",
    "QuotaError",
    "ReportResult",
    "Sample",
    "SamplingError",
    "SamplingSubscription",
    "SamplingWindow",
    "Seat",
    "Subscriber",
    "SubscriptionConfig",
    "SystemClock",
    "UnknownCategoryError",
    "UnknownWindowError",
    "WindowClosedError",
    "WindowStats",
    "event_fingerprint",
    "rank_key",
]

__version__ = "1.0.0"
