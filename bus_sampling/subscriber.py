"""The consumer-facing side of the bus.

The bus adapter only needs to hand over a :class:`~bus_sampling.model.Delivery`
once the upstream has sealed the window.  A subscriber receives that delivery
and may then continue consuming the returned samples (writing them to a file,
forwarding them to a downstream topic, ...).

Nothing here buffers the window body; the sampler keeps at most the payloads
attached to the events that currently hold a seat.
"""

from __future__ import annotations

import json
from abc import ABC, abstractmethod
from typing import Iterable

from .model import Delivery, Sample


class Subscriber(ABC):
    """A consumer that keeps consuming after the window is sealed."""

    @abstractmethod
    def on_delivery(self, delivery: Delivery) -> Iterable[object]:
        """Process the sealed sample list and return what was consumed."""

    def __call__(self, delivery: Delivery) -> Iterable[object]:
        return self.on_delivery(delivery)


class CollectingSubscriber(Subscriber):
    """Records delivered samples for inspection and downstream processing.

    ``consume`` is the "keep consuming" step: it appends the samples it has not
    seen before to :attr:`consumed`, keyed by ``(window_id, event_id)`` so a
    re-delivered window does not duplicate work.
    """

    def __init__(self) -> None:
        self.deliveries: list[Delivery] = []
        self.consumed: list[Sample] = []
        self._seen: set[tuple[str, str]] = set()

    def on_delivery(self, delivery: Delivery) -> Iterable[Sample]:
        self.deliveries.append(delivery)
        fresh: list[Sample] = []
        for sample in delivery.samples:
            marker = (delivery.window_id, sample.event_id)
            if marker in self._seen:
                continue
            self._seen.add(marker)
            self.consumed.append(sample)
            fresh.append(sample)
        return tuple(fresh)

    @property
    def consumed_ids(self) -> tuple[str, ...]:
        return tuple(sample.event_id for sample in self.consumed)


class JsonLinesSink(Subscriber):
    """Writes each delivered sample as one JSON line, then keeps going.

    The sink is opened lazily on the first delivery so that constructing a
    subscriber never performs I/O.
    """

    def __init__(self, path: str) -> None:
        self.path = path
        self.written = 0

    def on_delivery(self, delivery: Delivery) -> Iterable[Sample]:
        with open(self.path, "a", encoding="utf-8") as handle:
            for sample in delivery.samples:
                handle.write(
                    json.dumps(
                        {
                            "window": delivery.window_id,
                            "event_id": sample.event_id,
                            "category": sample.category,
                            "identity": sample.identity,
                            "rank_key": sample.rank_key,
                            "seat": sample.seat.value,
                            "payload": sample.payload,
                        },
                        sort_keys=True,
                    )
                )
                handle.write("\n")
                self.written += 1
        return delivery.samples
