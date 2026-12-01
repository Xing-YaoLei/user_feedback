"""Test doubles: a controllable clock and an in-memory broker/routing table.

Nothing here reads wall-clock time or performs I/O, so every test is
deterministic and every artefact lives inside this workspace.
"""

from __future__ import annotations

import itertools
from collections.abc import Callable
from dataclasses import dataclass, field

from .model import (
    PublishAck,
    QueueAlreadyExistsError,
    QueueGoneError,
    QueueNotFoundError,
    QueueRef,
    RouteNotFoundError,
)


class ManualClock:
    """A clock whose time only moves when the test moves it."""

    def __init__(self, start: int = 0) -> None:
        self._now = start

    def now(self) -> int:
        return self._now

    def advance(self, seconds: int) -> int:
        if seconds < 0:
            raise ValueError("ManualClock cannot move backwards")
        self._now += seconds
        return self._now

    def set(self, value: int) -> int:
        if value < self._now:
            raise ValueError("ManualClock cannot move backwards")
        self._now = value
        return self._now


@dataclass(slots=True)
class _QueueInstance:
    ref: QueueRef
    deliveries: list = field(default_factory=list)


@dataclass(frozen=True, slots=True)
class RecordedDelivery:
    """One message as it actually landed on a queue instance."""

    queue: QueueRef
    notification_id: str
    payload: object


class InMemoryBroker:
    """Routing table plus queue instances with delete / recreate support.

    * ``route(name, queue_name)`` points a logical route at a queue **name**.
    * ``delete_queue(queue_name)`` kills the live instance of that name; any
      captured :class:`QueueRef` for the old instance becomes stale.
    * ``create_queue(queue_name)`` (or ``recreate_queue``) makes a *new*
      instance with a fresh ``instance_id`` under the same name.
    """

    def __init__(self, instance_prefix: str = "q") -> None:
        self._routes: dict[str, str] = {}
        self._live: dict[str, _QueueInstance] = {}
        self._sequence = itertools.count(1)
        self._instance_prefix = instance_prefix
        self._receipts = itertools.count(1)
        self.history: list[RecordedDelivery] = []

    # -- routing ---------------------------------------------------------
    def route(self, route: str, queue_name: str) -> None:
        self._routes[route] = queue_name

    def unroute(self, route: str) -> None:
        self._routes.pop(route, None)

    def resolve(self, route: str) -> QueueRef:
        try:
            name = self._routes[route]
        except KeyError:
            raise RouteNotFoundError(f"route {route!r} is not configured") from None
        return self.current(queue_name=name)

    # -- queue lifecycle -------------------------------------------------
    def create_queue(self, queue_name: str) -> QueueRef:
        if queue_name in self._live:
            raise QueueAlreadyExistsError(f"queue {queue_name!r} already exists")
        instance = QueueRef(queue_name, f"{self._instance_prefix}-{next(self._sequence)}")
        self._live[queue_name] = _QueueInstance(instance)
        return instance

    def ensure_queue(self, queue_name: str) -> QueueRef:
        existing = self._live.get(queue_name)
        return existing.ref if existing is not None else self.create_queue(queue_name)

    def delete_queue(self, queue_name: str) -> QueueRef:
        try:
            instance = self._live.pop(queue_name)
        except KeyError:
            raise QueueNotFoundError(f"queue {queue_name!r} does not exist") from None
        return instance.ref

    def recreate_queue(self, queue_name: str) -> QueueRef:
        if queue_name in self._live:
            self.delete_queue(queue_name)
        return self.create_queue(queue_name)

    def current(self, *, queue_name: str) -> QueueRef:
        try:
            return self._live[queue_name].ref
        except KeyError:
            raise QueueNotFoundError(f"queue {queue_name!r} does not exist") from None

    def is_live(self, ref: QueueRef) -> bool:
        instance = self._live.get(ref.name)
        return instance is not None and instance.ref.instance_id == ref.instance_id

    # -- delivery --------------------------------------------------------
    def publish(self, ref: QueueRef, notification_id: str, payload: object) -> PublishAck:
        if not self.is_live(ref):
            raise QueueGoneError(f"queue instance {ref} no longer exists")
        instance = self._live[ref.name]
        instance.deliveries.append((notification_id, payload))
        self.history.append(RecordedDelivery(ref, notification_id, payload))
        return PublishAck(
            receipt_id=f"rcpt-{next(self._receipts)}",
            queue=ref,
            notification_id=notification_id,
        )

    def messages(self, queue_name: str) -> list[tuple[str, object]]:
        instance = self._live.get(queue_name)
        return list(instance.deliveries) if instance else []

    def message_ids(self, queue_name: str) -> list[str]:
        return [nid for nid, _ in self.messages(queue_name)]

    def deliveries(self) -> list[RecordedDelivery]:
        return list(self.history)


class CallableClock:
    """Adapter for an arbitrary deterministic time source."""

    def __init__(self, source: Callable[[], int]) -> None:
        self._source = source

    def now(self) -> int:
        return self._source()
