"""End-to-end demonstration of preview / approve / publish.

Run with ``python3 -B -m configcenter``.  The demo uses a manual clock and a
fixed HMAC secret so its output is reproducible.
"""

from __future__ import annotations

import json
import sys
from typing import Any

from .center import ConfigCenter, describe_result
from .clock import ManualClock


def build_demo_center() -> ConfigCenter:
    clock = ManualClock("2026-03-01T09:00:00+00:00")
    center = ConfigCenter.build(
        global_config={
            "http.timeout_ms": 1000,
            "http.retries": 2,
            "feature.new_checkout": False,
        },
        groups={
            "prod": {"http.timeout_ms": 1500, "http.retries": 3},
            "staging": {"http.timeout_ms": 1200},
        },
        instances={
            "prod-a": "prod",
            "prod-b": "prod",
            "prod-c": "prod",
            "stage-a": "staging",
            "lab-1": None,
        },
        clock=clock,
        secret=b"demo-secret",
    )
    # One instance pins its own timeout; a group change must not reach it.
    center.set_value("http.timeout_ms", 2000, scope="instance", instance="prod-c")
    return center


def show(title: str, payload: Any) -> None:
    print()
    print(title)
    print("-" * len(title))
    print(json.dumps(payload, indent=2, sort_keys=True, default=str))


def main(argv: list[str] | None = None) -> int:
    center = build_demo_center()

    print("Effective values before any change")
    for instance_id in center.instances():
        print(f"  {instance_id:8s} {center.effective(instance_id, 'http.timeout_ms')}")

    draft = center.draft(description="raise prod timeout to 2500ms")
    draft.set("http.timeout_ms", 2500, scope="group", group="prod")

    preview = center.preview(draft)
    show("Preview: affected instances", preview.summary())

    credential = center.approve(preview, reviewer="alice", note="planned capacity bump")
    print()
    print(f"credential {credential.credential_id[:8]} bound to "
          f"{credential.affected_instances}")

    # Concurrent, unrelated change: a different key in a different layer.
    center.set_value("http.retries", 5, scope="instance", instance="lab-1")

    result = center.publish(credential, reviewer="alice")
    print()
    for line in describe_result(result):
        print(line)

    show("Audit log", center.audit_log())
    return 0 if result.ok else 1


if __name__ == "__main__":  # pragma: no cover - script entry point
    sys.exit(main())
