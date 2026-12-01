#!/usr/bin/env python3
"""Minimal runnable example: one holder confirms, the write publishes immediately.

Run from the project root:

    python3 -B examples/quickstart.py
"""

from __future__ import annotations

import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from leasecoord import Coordinator, ReadNode, VirtualClock  # noqa: E402


def main() -> int:
    clock = VirtualClock(0.0)
    coordinator = Coordinator(clock=clock, initial_value="v0")

    node = ReadNode("node-1", coordinator, transport=None, clock=clock)
    grant = node.acquire(ttl=10)
    print(f"acquired {grant.lease_id} for generation {grant.generation}, "
          f"deadline={grant.deadline}")
    print(f"cache read before write: {node.cached_read()!r}")

    publication = coordinator.submit_write("v1")
    print(f"write submitted as {publication.publication_id}; "
          f"draining generation {publication.drain_generation}")

    result = node.confirm_deactivation()
    print(f"deactivation ack verdict: {result.outcome.value} "
          f"(accepted={result.accepted})")
    print(f"published at t={publication.published_at} "
          f"reason={publication.publish_reason}")
    print(f"coordinator now at generation {coordinator.generation} "
          f"value={coordinator.value!r}")

    outcome = node.read()
    print(f"node read after switch: status={outcome.status} "
          f"value={outcome.value!r} generation={outcome.generation}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
