"""Public data model for the delayed-publish module.

The module deliberately keeps *queue name* and *queue instance* separate:

* a route points at a queue **name**;
* a queue name can be deleted and re-created, producing a **new instance id**.

That distinction is what makes ``LOCK_AT_SUBMIT`` meaningful: it captures the
instance, not merely the name, so a deleted-and-recreated queue can be
distinguished from the queue that was originally selected.
"""

from __future__ import annotations

from dataclasses import dataclass
from enum import Enum
from typing import Any


class TargetMode(str, Enum):
    """How the submitter chooses a destination queue."""

    #: Resolve the route and capture the live queue *instance* while submitting.
    LOCK_AT_SUBMIT = "lock_at_submit"
    #: Do nothing at submit time; resolve the route when the notification is due.
    RESOLVE_AT_DUE = "resolve_at_due"


class NotificationStatus(str, Enum):
    """Lifecycle states of a scheduled notification."""

    PENDING = "pending"
    DELIVERED = "delivered"
    CANCELLED = "cancelled"
    #: A queue instance captured by ``LOCK_AT_SUBMIT`` no longer exists.
    #: This is the explicit "the original target is gone" state.
    LOCKED_TARGET_LOST = "locked_target_lost"
    #: ``RESOLVE_AT_DUE`` could not resolve the route to a live queue at due time.
    TARGET_UNAVAILABLE = "target_unavailable"

    @property
    def terminal(self) -> bool:
        return self is not NotificationStatus.PENDING


class DelayedPublishError(Exception):
    """Base class for errors raised by this module."""


class InvalidScheduleError(DelayedPublishError, ValueError):
    """The supplied schedule or target mode is invalid."""


class DuplicateNotificationError(DelayedPublishError, ValueError):
    """A notification with the same id has already been registered."""


class UnknownNotificationError(DelayedPublishError, LookupError):
    """No notification with the requested id is known."""


class TargetUnavailableError(DelayedPublishError, LookupError):
    """A target cannot be locked at submit time."""


class RouteNotFoundError(TargetUnavailableError):
    """A route has no destination in the routing table."""


class QueueNotFoundError(TargetUnavailableError):
    """The named queue has no live current instance.

    Resolving a route to a deleted queue is a target-unavailable condition, so
    this is a :class:`TargetUnavailableError` as well as a lookup error.
    """


class QueueAlreadyExistsError(DelayedPublishError, ValueError):
    """The named queue already has a live current instance."""


class QueueGoneError(DelayedPublishError, LookupError):
    """A previously captured queue instance is no longer live."""


@dataclass(frozen=True, slots=True)
class QueueRef:
    """Immutable identity of one queue *instance*.

    ``name`` is the human-facing queue name while ``instance_id`` distinguishes
    successive incarnations of the same name.
    """

    name: str
    instance_id: str

    def __str__(self) -> str:  # pragma: no cover - trivial
        return f"{self.name}@{self.instance_id}"


@dataclass(frozen=True, slots=True)
class PublishAck:
    """Minimal acknowledgement returned by a broker after enqueueing.

    The broker only proves *that* and *where* a message landed; the publisher
    enriches it into a full :class:`DeliveryReceipt`.
    """

    receipt_id: str
    queue: QueueRef
    notification_id: str


@dataclass(frozen=True, slots=True)
class DeliveryReceipt:
    """Proof that a notification was placed on a concrete queue instance."""

    receipt_id: str
    notification_id: str
    queue_name: str
    queue_instance_id: str
    target_mode: TargetMode
    scheduled_for: Any
    delivered_at: Any
    payload: Any = None

    @property
    def destination(self) -> QueueRef:
        return QueueRef(self.queue_name, self.queue_instance_id)


@dataclass(frozen=True, slots=True)
class NotificationResult:
    """Immutable snapshot of one notification's recorded outcome.

    ``accepted_action`` is the action the module accepted first and which
    therefore decided the outcome: ``"cancel"`` or ``"advance"``.  It stays
    unchanged when later, rejected retries are attempted.
    """

    notification_id: str
    route: str
    payload: Any
    due_at: Any
    target_mode: TargetMode
    status: NotificationStatus
    submitted_at: Any
    locked_target: QueueRef | None = None
    delivered_to: QueueRef | None = None
    receipt: DeliveryReceipt | None = None
    accepted_action: str | None = None
    reason: str | None = None
    finished_at: Any | None = None

    @property
    def is_terminal(self) -> bool:
        return self.status.terminal

    @property
    def original_target(self) -> QueueRef | None:
        """The instance locked at submit time (``None`` for late binding)."""

        return self.locked_target


@dataclass(frozen=True, slots=True)
class CancelResult:
    """Outcome of a cancel request, including rejected/idempotent retries."""

    notification_id: str
    #: ``True`` only for the call that actually moved the notification from
    #: pending to cancelled.  A repeated cancel is ``False`` but still returns
    #: the recorded, unchanged result.
    accepted: bool
    status: NotificationStatus
    result: NotificationResult
    reason: str | None = None


@dataclass(frozen=True, slots=True)
class AdvanceReport:
    """What one due-processing pass did."""

    now: Any
    #: Notifications that reached a terminal state during this pass.  A retry
    #: after everything has settled returns an empty tuple; use
    #: :meth:`DelayedPublisher.get` to read the retained outcome.
    processed: tuple[NotificationResult, ...] = ()

    def by_id(self) -> dict[str, NotificationResult]:
        return {item.notification_id: item for item in self.processed}
