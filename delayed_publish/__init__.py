"""Delayed publication with selectable target binding.

Quick start::

    from delayed_publish import (
        DelayedPublisher, InMemoryBroker, ManualClock, TargetMode,
    )

    clock = ManualClock()
    broker = InMemoryBroker()
    broker.create_queue("orders")
    broker.route("orders.v1", "orders")

    publisher = DelayedPublisher(clock, broker)
    publisher.schedule(
        "n1", route="orders.v1", payload={"hello": "world"},
        delay=60, target_mode=TargetMode.LOCK_AT_SUBMIT,
    )
    publisher.advance(seconds=60)
    print(publisher.get("n1").status)          # NotificationStatus.DELIVERED
    print(publisher.get("n1").receipt.destination)

See ``README.md`` for the full contract.
"""

from .adapters import CallableClock, InMemoryBroker, ManualClock, RecordedDelivery
from .model import (
    AdvanceReport,
    CancelResult,
    DelayedPublishError,
    DeliveryReceipt,
    DuplicateNotificationError,
    InvalidScheduleError,
    NotificationResult,
    NotificationStatus,
    PublishAck,
    QueueAlreadyExistsError,
    QueueGoneError,
    QueueNotFoundError,
    QueueRef,
    RouteNotFoundError,
    TargetMode,
    TargetUnavailableError,
    UnknownNotificationError,
)
from .publisher import Clock, DelayedPublisher, TargetResolver

__all__ = [
    "AdvanceReport",
    "CallableClock",
    "CancelResult",
    "Clock",
    "DelayedPublishError",
    "DelayedPublisher",
    "DeliveryReceipt",
    "DuplicateNotificationError",
    "InMemoryBroker",
    "InvalidScheduleError",
    "ManualClock",
    "NotificationResult",
    "NotificationStatus",
    "PublishAck",
    "QueueAlreadyExistsError",
    "QueueGoneError",
    "QueueNotFoundError",
    "QueueRef",
    "RecordedDelivery",
    "RouteNotFoundError",
    "TargetMode",
    "TargetResolver",
    "TargetUnavailableError",
    "UnknownNotificationError",
]

__version__ = "1.0.0"
