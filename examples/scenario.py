"""End-to-end scenario driven from a small CLI.

Registers both binding modes against one queue, applies a routing change and a
delete/recreate cycle, then goes due and prints the actual destinations.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from delayed_publish import (  # noqa: E402
    DelayedPublisher,
    InMemoryBroker,
    ManualClock,
    NotificationStatus,
)


def build(scenario: str) -> dict:
    clock = ManualClock(start=0)
    broker = InMemoryBroker(instance_prefix="q")
    broker.create_queue("main")
    broker.route("alerts", "main")
    broker.route("reports", "main")
    publisher = DelayedPublisher(clock, broker)

    original = broker.current(queue_name="main")
    records = {}

    if scenario == "reroute":
        publisher.schedule("alerts#1", route="alerts", due_at=60, target_mode="lock_at_submit")
        publisher.schedule("reports#1", route="reports", due_at=60, target_mode="resolve_at_due")
        broker.create_queue("hot")
        broker.route("alerts", "hot")
        broker.route("reports", "hot")
    elif scenario == "recreate":
        publisher.schedule("alerts#1", route="alerts", due_at=60, target_mode="lock_at_submit")
        publisher.schedule("reports#1", route="reports", due_at=60, target_mode="resolve_at_due")
        broker.delete_queue("main")
        broker.recreate_queue("main")
    elif scenario == "cancel-before-due":
        publisher.schedule("alerts#1", route="alerts", due_at=60, target_mode="lock_at_submit")
        publisher.schedule("reports#1", route="reports", due_at=60, target_mode="resolve_at_due")
        publisher.cancel("alerts#1", reason="operator cancelled")
    else:  # pragma: no cover - argparse rejects others
        raise SystemExit(f"unknown scenario {scenario!r}")

    publisher.advance(to=60)

    for nid in ("alerts#1", "reports#1"):
        result = publisher.get(nid)
        records[nid] = {
            "status": result.status.value,
            "locked_target": str(result.locked_target) if result.locked_target else None,
            "destination": str(result.delivered_to) if result.delivered_to else None,
            "receipt": receipt_dict(result),
        }

    return {
        "scenario": scenario,
        "original": str(original),
        "records": records,
        "broker_history": [
            {"notification": d.notification_id, "queue": str(d.queue)}
            for d in broker.deliveries()
        ],
        "queues": {
            name: broker.message_ids(name) for name in sorted({d.queue.name for d in broker.deliveries()} | {"main"})
        },
    }


def receipt_dict(result) -> dict | None:
    if result.receipt is None:
        return None
    receipt = result.receipt
    return {
        "receipt_id": receipt.receipt_id,
        "queue_name": receipt.queue_name,
        "queue_instance_id": receipt.queue_instance_id,
        "target_mode": receipt.target_mode.value,
        "scheduled_for": receipt.scheduled_for,
        "delivered_at": receipt.delivered_at,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--scenario",
        choices=("reroute", "recreate", "cancel-before-due"),
        default="recreate",
    )
    args = parser.parse_args(argv)
    print(json.dumps(build(args.scenario), indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
