"""Bus-facing subscription object: windows in, deliveries out.

A subscription owns the configuration (validated once, at creation), creates
windows on demand and hands the sealed delivery to the subscriber.  The
subscriber is the only component that ever sees a whole window, and it sees it
only after the upstream has explicitly sealed the window.
"""

from __future__ import annotations

from datetime import datetime
from typing import Callable, Iterable, Mapping

from .clock import Clock
from .config import SubscriptionConfig
from .errors import SamplingError, UnknownWindowError
from .model import Delivery, Event, ReportResult, WindowStats
from .window import SamplingWindow

class SamplingSubscription:
    """A subscriber's sampling subscription to one bus topic.

    Typical use::

        subscription = SamplingSubscription(
            total_seats=20,
            reserved={"alarm": 3, "security": 2},
            seed=20260801,
        )
        subscription.on_window("2026-08-01T10:00", subscriber)
        subscription.report("2026-08-01T10:00", event)
        delivery = subscription.seal_window("2026-08-01T10:00")
    """

    def __init__(
        self,
        *,
        total_seats: int | None = None,
        reserved: Mapping[str, int] | None = None,
        seed: str | int | None = None,
        strict_categories: bool | None = None,
        config: SubscriptionConfig | None = None,
        clock: Clock | None = None,
    ) -> None:
        options = {
            "total_seats": total_seats,
            "reserved": reserved,
            "seed": seed,
            "strict_categories": strict_categories,
        }
        given = [name for name, value in options.items() if value is not None]
        if config is not None:
            if given:
                raise SamplingError(
                    "pass either a SubscriptionConfig or the individual options "
                    f"({', '.join(given)}), not both"
                )
            self.config = config
        else:
            self.config = SubscriptionConfig(
                total_seats=20 if total_seats is None else total_seats,
                reserved=dict(reserved or {}),
                seed="default" if seed is None else seed,
                strict_categories=bool(strict_categories),
            )
        self._clock = clock
        self._windows: dict[str, SamplingWindow] = {}
        self._consumers: dict[str, Callable[[Delivery], object]] = {}
        self._deliveries: dict[str, Delivery] = {}
        self._default_consumer: Callable[[Delivery], object] | None = None

    # -- subscription setup ------------------------------------------------

    def set_consumer(self, consumer: Callable[[Delivery], object]) -> None:
        """Register a consumer used for every window that has no own consumer."""
        self._default_consumer = consumer

    def on_window(
        self, window_id: str, consumer: Callable[[Delivery], object] | None = None
    ) -> None:
        """Register ``consumer`` (or the default consumer) for one window."""
        handler = consumer if consumer is not None else self._default_consumer
        if handler is None:
            raise SamplingError(
                f"no consumer registered for window {window_id!r} and no default set"
            )
        self._consumers[window_id] = handler

    # -- window lifecycle --------------------------------------------------

    def open_window(
        self,
        window_id: str,
        *,
        consumer: Callable[[Delivery], object] | None = None,
    ) -> SamplingWindow:
        """Create the window named ``window_id`` (idempotent)."""
        if window_id in self._windows:
            if consumer is not None:
                self._consumers[window_id] = consumer
            return self._windows[window_id]
        window = SamplingWindow(
            self.config, window_id=window_id, clock=self._clock
        )
        self._windows[window_id] = window
        if consumer is not None:
            self._consumers[window_id] = consumer
        return window

    def window(self, window_id: str) -> SamplingWindow:
        try:
            return self._windows[window_id]
        except KeyError:
            raise UnknownWindowError(f"no such window: {window_id!r}") from None

    def report(
        self, window_id: str, event: Event, *, observed_at: datetime | None = None
    ) -> ReportResult:
        """Report an event into ``window_id``, opening the window if needed."""
        window = self.open_window(window_id)
        return window.report(event, observed_at=observed_at)

    def report_many(
        self,
        window_id: str,
        events: Iterable[Event],
        *,
        observed_at: datetime | None = None,
    ) -> list[ReportResult]:
        """Report a batch of events into ``window_id``, in order."""
        window = self.open_window(window_id)
        return [window.report(event, observed_at=observed_at) for event in events]

    def seal_window(
        self, window_id: str, *, sealed_at: datetime | None = None
    ) -> Delivery:
        """Seal ``window_id`` upstream-side and dispatch it to the subscriber.

        Sealing is what the upstream announces explicitly; the subscriber is
        called exactly once per window and receives the finished sample list.
        """
        window = self.window(window_id)
        delivery = window.seal(sealed_at=sealed_at)
        if window_id in self._deliveries:
            return self._deliveries[window_id]

        handler = self._consumers.get(window_id) or self._default_consumer
        self._deliveries[window_id] = delivery
        if handler is not None:
            handler(delivery)
        return delivery

    def seal_all(self, *, sealed_at: datetime | None = None) -> list[Delivery]:
        """Seal every open window, oldest window id first."""
        return [
            self.seal_window(window_id, sealed_at=sealed_at)
            for window_id in sorted(self._windows)
        ]

    # -- introspection -----------------------------------------------------

    def deliveries(self) -> tuple[Delivery, ...]:
        return tuple(self._deliveries[key] for key in sorted(self._deliveries))

    def stats(self, window_id: str) -> WindowStats:
        return self.window(window_id).stats()

    def is_sealed(self, window_id: str) -> bool:
        return self.window(window_id).sealed


class InMemoryBus:
    """A tiny adapter that mimics a message bus for tests and local demos.

    Events are queued and only handed to the subscription when ``flush`` is
    called, so a test can build any batch split and arrival order it likes.
    """

    def __init__(self, subscription: SamplingSubscription) -> None:
        self.subscription = subscription
        self._queues: dict[str, list[Event]] = {}
        self.delivered: list[Delivery] = []

    def send(self, window_id: str, event: Event) -> None:
        self._queues.setdefault(window_id, []).append(event)

    def flush(self, window_id: str) -> list[ReportResult]:
        events = self._queues.pop(window_id, [])
        return self.subscription.report_many(window_id, events)

    def seal(self, window_id: str, *, sealed_at: datetime | None = None) -> Delivery:
        """Flush what is queued, then let the upstream seal the window."""
        self.flush(window_id)
        delivery = self.subscription.seal_window(window_id, sealed_at=sealed_at)
        self.delivered.append(delivery)
        return delivery

    def pending(self, window_id: str) -> int:
        return len(self._queues.get(window_id, ()))
