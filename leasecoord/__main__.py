"""Command-line entry point: ``python3 -B -m leasecoord [--json]``.

Runs the deterministic two-round scenario and prints either a human-readable
timeline (default) or the structured report as JSON.
"""

from __future__ import annotations

import argparse
import json
import sys
from typing import Sequence

from .scenario import render_timeline, run_two_round_scenario


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python3 -B -m leasecoord",
        description=(
            "Deterministic demo of generation lease draining: two write "
            "rounds with an active ack, a disconnected holder, and a late "
            "old-generation acknowledgement."
        ),
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="print the structured scenario report as JSON",
    )
    parser.add_argument(
        "--ttl",
        type=float,
        default=10.0,
        help="lease TTL in virtual seconds (default: 10)",
    )
    parser.add_argument(
        "--quiet",
        action="store_true",
        help="with the default text output, only print the final summary",
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    report = run_two_round_scenario(ttl=args.ttl)

    if args.json:
        json.dump(report.to_dict(), sys.stdout, indent=2, ensure_ascii=False, default=str)
        sys.stdout.write("\n")
        return 0

    if args.quiet:
        times = report.publish_times()
        print(
            f"round1 published at t={times['round1']:g} "
            f"({report.round1.publish_reason}); "
            f"round2 published at t={times['round2']:g} "
            f"({report.round2.publish_reason}); "
            f"final generation={report.coordinator.generation} "
            f"value={report.coordinator.value!r}"
        )
    else:
        print(render_timeline(report))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
