#!/usr/bin/env python3
"""Runnable walkthrough of the delayed-publish contract.

Run from the project root::

    python3 -B examples/demo.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from delayed_publish import (  # noqa: E402
    DelayedPublisher,
    InMemoryBroker,
    ManualClock,
    NotificationStatus,
    TargetMode,
)


def main() -> None:
    clock = ManualClock(start=0)
    broker = InMemoryBroker(instance_prefix="inst")
    broker.create_queue("ops")
    broker.route("alerts", "ops")
    broker.route("reports", "ops")
    publisher = DelayedPublisher(clock, broker)

    print("queues:", {name: str(broker.current(queue_name=name)) for name in ("ops",)})
    original = broker.current(queue_name="ops")

    # 1) Two notifications, opposite binding strategies, both registered
    #    before the duty officer touches routing.
    publisher.schedule(
        "alert#1",
        route="alerts",
        payload={"text": "disk almost full"},
        due_at=60,
        target_mode=TargetMode.LOCK_AT_SUBMIT,
    )
    publisher.schedule(
        "report#1",
        route="reports",
        payload={"text": "nightly report"},
        due_at=60,
        target_mode=TargetMode.RESOLVE_AT_DUE,
    )
    print("\npending:", [r.notification_id for r in publisher.pending()])

    # 2) Before they are due: re-route both, then delete and recreate "ops"
    #    under the same name (new instance id).
    broker.create_queue("ops-hot")
    broker.route("alerts", "ops-hot")
    broker.route("reports", "ops-hot")
    broker.delete_queue("ops")
    rebuilt = broker.recreate_queue("ops")
    print("rebuilt ops:", original, "->", rebuilt)

    # 3) One notification is cancelled before the clock advances.
    publisher.schedule(
        "alert#2", route="alerts", payload={"text": "cancelled"}, delay=60,
        target_mode=TargetMode.LOCK_AT_SUBMIT,
    )
    publisher.cancel("alert#2", reason="operator cancelled it")

    # 4) Clock reaches due time.
    report = publisher.advance(to=60)

    print("\nsettled in this pass:", [r.notification_id for r in report.processed])
    for nid in ("alert#1", "report#1", "alert#2"):
        result = publisher.get(nid)
        destination = result.delivered_to or "-"
        print(f"  {nid:10s} status={result.status.value:18s} dest={destination}")

    # 5) Retrying a cancel after settlement returns the stored outcome.
    retry = publisher.cancel("report#1")
    print("\nretry cancel report#1 ->", retry.accepted, retry.reason)

    print("\nbroker history:")
    for delivery in broker.deliveries():
        print(f"  {delivery.notification_id} -> {delivery.queue}")
    print("ops messages:", broker.message_ids("ops"))
    print("ops-hot messages:", broker.message_ids("ops-hot"))

    assert publisher.get("alert#1").status is NotificationStatus.LOCKED_TARGET_LOST
    assert publisher.get("report#1").status is NotificationStatus.DELIVERED
    assert publisher.get("alert#2").status is NotificationStatus.CANCELLED


if __name__ == "__main__":
    main()
