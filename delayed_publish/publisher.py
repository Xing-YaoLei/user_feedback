"""Delayed publication of notifications with selectable target binding.

Two binding strategies coexist:

``TargetMode.LOCK_AT_SUBMIT``
    While registering, the route is resolved and the *live queue instance* is
    captured.  ``advance()`` publishes to exactly that instance.  If the queue
    was deleted in the meantime, the outcome is
    :attr:`NotificationStatus.LOCKED_TARGET_LOST` and its
    ``locked_target`` names the vanished instance.

``TargetMode.RESOLVE_AT_DUE``
    Nothing is resolved at submit time.  ``advance()`` resolves the route when
    the notification is due, so routing changes and delete/recreate cycles are
    observed.  If the route or its queue is unusable then, the outcome is
    :attr:`NotificationStatus.TARGET_UNAVAILABLE`.

Cancellation and clock advancement race through a single acceptance point:
whichever call is accepted first fixes the terminal result, and any later
retry returns that stored result unchanged.
"""

from __future__ import annotations

import itertools
import threading
from collections.abc import Mapping
from dataclasses import replace
from typing import Any, Protocol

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
    QueueRef,
    TargetMode,
    TargetUnavailableError,
    UnknownNotificationError,
)


class Clock(Protocol):
    def now(self) -> int: ...


class TargetResolver(Protocol):
    """The slice of broker behaviour this module depends on."""

    def resolve(self, route: str) -> QueueRef: ...

    def is_live(self, ref: QueueRef) -> bool: ...

    def publish(self, ref: QueueRef, notification_id: str, payload: object) -> PublishAck: ...


class DelayedPublisher:
    """Registry of pending notifications plus the ``advance`` due-sweep.

    All methods are synchronous and (aside from the injected adapters) perform
    no I/O.  ``cancel`` and ``advance`` serialise on one re-entrant lock, so
    even when callers race from different threads the action the module
    accepts first fixes the terminal outcome; the loser observes that stored
    outcome instead of overwriting it.
    """

    def __init__(self, clock: Clock, broker: TargetResolver) -> None:
        self._clock = clock
        self._broker = broker
        self._pending: dict[str, NotificationResult] = {}
        self._finished: dict[str, NotificationResult] = {}
        self._order: dict[str, int] = {}
        self._sequence = itertools.count()
        self._lock = threading.RLock()

    # -- injected adapters (read-only) -----------------------------------
    @property
    def clock(self) -> Clock:
        return self._clock

    @property
    def broker(self) -> TargetResolver:
        return self._broker

    # -- registration ----------------------------------------------------
    def schedule(
        self,
        notification_id: str,
        *,
        route: str,
        payload: Any = None,
        delay: int | None = None,
        due_at: int | None = None,
        target_mode: TargetMode | str = TargetMode.LOCK_AT_SUBMIT,
    ) -> NotificationResult:
        """Register a delayed notification and return its pending snapshot.

        ``LOCK_AT_SUBMIT`` resolves the route immediately and fails fast with
        :class:`TargetUnavailableError` if the queue does not exist, so no
        silently-undeliverable notification is ever registered.
        """

        with self._lock:
            return self._schedule(
                notification_id,
                route=route,
                payload=payload,
                delay=delay,
                due_at=due_at,
                target_mode=target_mode,
            )

    def _schedule(
        self,
        notification_id: str,
        *,
        route: str,
        payload: Any,
        delay: int | None,
        due_at: int | None,
        target_mode: TargetMode | str,
    ) -> NotificationResult:
        if not notification_id:
            raise InvalidScheduleError("notification_id must be non-empty")
        if notification_id in self._pending or notification_id in self._finished:
            raise DuplicateNotificationError(f"notification {notification_id!r} already registered")

        mode = TargetMode(target_mode)
        now = self._clock.now()

        if due_at is not None and delay is not None:
            raise InvalidScheduleError("pass either due_at or delay, not both")
        if due_at is None:
            if delay is None:
                raise InvalidScheduleError("one of due_at or delay is required")
            if delay < 0:
                raise InvalidScheduleError("delay must be non-negative")
            due_at = now + delay
        elif due_at < now:
            raise InvalidScheduleError("due_at is in the past")

        locked: QueueRef | None = None
        if mode is TargetMode.LOCK_AT_SUBMIT:
            try:
                locked = self._broker.resolve(route)
            except DelayedPublishError:
                raise
            except LookupError as exc:  # defensive: resolver may raise KeyError
                raise TargetUnavailableError(f"route {route!r} has no target") from exc

        result = NotificationResult(
            notification_id=notification_id,
            route=route,
            payload=payload,
            due_at=due_at,
            target_mode=mode,
            status=NotificationStatus.PENDING,
            submitted_at=now,
            locked_target=locked,
        )
        self._pending[notification_id] = result
        self._order[notification_id] = next(self._sequence)
        return result

    def schedule_many(self, specs: Mapping[str, Any]) -> list[NotificationResult]:
        """Bulk registration preserving iteration order.

        Held under one lock so that a batch of notifications is registered
        against a single routing snapshot; either all succeed or, on the first
        error, none of the later ones are registered.
        """

        with self._lock:
            return [self.schedule(nid, **kwargs) for nid, kwargs in specs.items()]

    # -- inspection ------------------------------------------------------
    def get(self, notification_id: str) -> NotificationResult:
        """Return the current or retained outcome for a notification."""

        with self._lock:
            return self._lookup(notification_id)

    def _lookup(self, notification_id: str) -> NotificationResult:
        try:
            return self._pending[notification_id]
        except KeyError:
            pass
        except TypeError:  # pragma: no cover - unhashable id
            raise UnknownNotificationError(f"notification {notification_id!r} is unknown") from None
        try:
            return self._finished[notification_id]
        except KeyError:
            raise UnknownNotificationError(f"notification {notification_id!r} is unknown") from None

    def pending(self) -> list[NotificationResult]:
        with self._lock:
            return [
                self._pending[nid] for nid in sorted(self._pending, key=self._order.__getitem__)
            ]

    def __contains__(self, notification_id: object) -> bool:
        with self._lock:
            return notification_id in self._pending or notification_id in self._finished

    # -- cancel ----------------------------------------------------------
    def cancel(self, notification_id: str, *, reason: str | None = None) -> CancelResult:
        """Attempt to cancel.  Ordering against ``advance`` decides the winner.

        * pending  -> accepted; terminal status ``CANCELLED``.
        * already terminal -> ``accepted=False``; the original recorded result
          is returned unchanged, so a retry can always read what happened.
        """

        with self._lock:
            return self._cancel(notification_id, reason)

    def _cancel(self, notification_id: str, reason: str | None) -> CancelResult:
        try:
            current = self._pending.get(notification_id)
        except TypeError:  # pragma: no cover - unhashable id
            raise UnknownNotificationError(f"notification {notification_id!r} is unknown") from None

        if current is None:
            if notification_id in self._finished:
                settled = self._finished[notification_id]
                return CancelResult(
                    notification_id=notification_id,
                    accepted=False,
                    status=settled.status,
                    result=settled,
                    reason=self._reject_reason(settled, "cancel"),
                )
            raise UnknownNotificationError(f"notification {notification_id!r} is unknown")

        now = self._clock.now()
        settled = replace(
            current,
            status=NotificationStatus.CANCELLED,
            accepted_action="cancel",
            reason=reason or "cancelled before delivery",
            finished_at=now,
        )
        self._settle(settled)
        return CancelResult(
            notification_id=notification_id,
            accepted=True,
            status=NotificationStatus.CANCELLED,
            result=settled,
            reason=settled.reason,
        )

    # -- due processing --------------------------------------------------
    def advance(self, *, seconds: int | None = None, to: int | None = None) -> AdvanceReport:
        """Settle every notification whose ``due_at`` has been reached.

        The clock may be advanced directly (``seconds``/``to``) when it exposes
        those methods; otherwise callers move their own clock and call
        ``advance()``.  Notifications are processed in registration order.
        """

        if seconds is not None and to is not None:
            raise ValueError("pass either seconds or to, not both")
        with self._lock:
            if seconds is not None:
                _move_clock(self._clock, "advance", seconds)
            if to is not None:
                _move_clock(self._clock, "set", to)

            now = self._clock.now()
            due = [
                nid
                for nid in sorted(self._pending, key=self._order.__getitem__)
                if self._pending[nid].due_at <= now
            ]

            processed: list[NotificationResult] = []
            for nid in due:
                # Re-check: a nested call could have settled it, and list order
                # is the only guarantee we rely on.
                current = self._pending.get(nid)
                if current is None:
                    continue
                processed.append(self._deliver(current, now))
            return AdvanceReport(now=now, processed=tuple(processed))

    def _deliver(self, current: NotificationResult, now: int) -> NotificationResult:
        if current.target_mode is TargetMode.LOCK_AT_SUBMIT:
            target = current.locked_target
            if target is None:  # pragma: no cover - schedule() enforces this
                lost = replace(
                    current,
                    status=NotificationStatus.TARGET_UNAVAILABLE,
                    accepted_action="advance",
                    reason="locked target was never captured",
                    finished_at=now,
                )
                self._settle(lost)
                return lost
            if not self._broker.is_live(target):
                lost = replace(
                    current,
                    status=NotificationStatus.LOCKED_TARGET_LOST,
                    accepted_action="advance",
                    reason=(
                        f"locked queue instance {target} was deleted before delivery; "
                        "the queue may have been recreated under the same name"
                    ),
                    finished_at=now,
                )
                self._settle(lost)
                return lost
            return self._publish(current, target, now)

        # RESOLVE_AT_DUE: decide the destination now.
        try:
            target = self._broker.resolve(current.route)
        except LookupError as exc:
            unavailable = replace(
                current,
                status=NotificationStatus.TARGET_UNAVAILABLE,
                accepted_action="advance",
                reason=f"route {current.route!r} could not be resolved at due time: {exc}",
                finished_at=now,
            )
            self._settle(unavailable)
            return unavailable
        return self._publish(current, target, now)

    def _publish(
        self, current: NotificationResult, target: QueueRef, now: int
    ) -> NotificationResult:
        try:
            ack = self._broker.publish(target, current.notification_id, current.payload)
        except LookupError as exc:
            # The instance vanished between the liveness check and publish.
            status = (
                NotificationStatus.LOCKED_TARGET_LOST
                if current.target_mode is TargetMode.LOCK_AT_SUBMIT
                else NotificationStatus.TARGET_UNAVAILABLE
            )
            failed = replace(
                current,
                status=status,
                accepted_action="advance",
                reason=f"publish to {target} failed: {exc}",
                finished_at=now,
            )
            self._settle(failed)
            return failed

        receipt = DeliveryReceipt(
            receipt_id=ack.receipt_id,
            notification_id=current.notification_id,
            queue_name=ack.queue.name,
            queue_instance_id=ack.queue.instance_id,
            target_mode=current.target_mode,
            scheduled_for=current.due_at,
            delivered_at=now,
            payload=current.payload,
        )
        delivered = replace(
            current,
            status=NotificationStatus.DELIVERED,
            delivered_to=ack.queue,
            receipt=receipt,
            accepted_action="advance",
            reason=None,
            finished_at=now,
        )
        self._settle(delivered)
        return delivered

    # -- internals -------------------------------------------------------
    def _settle(self, result: NotificationResult) -> None:
        self._pending.pop(result.notification_id, None)
        self._finished[result.notification_id] = result

    @staticmethod
    def _reject_reason(settled: NotificationResult, attempted: str) -> str:
        action = settled.accepted_action or "unknown"
        return (
            f"{attempted} rejected: the module already accepted {action!r} first; "
            f"recorded status is {settled.status.value}"
        )


def _move_clock(clock: Any, method: str, value: int) -> None:
    fn = getattr(clock, method, None)
    if fn is None:
        raise TypeError(
            f"clock does not support {method}(); move it yourself and call advance()"
        )
    fn(value)
