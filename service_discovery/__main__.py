"""Command-line entry point: ``python3 -B -m service_discovery [demo|parse]``."""

from __future__ import annotations

import sys
from typing import Sequence

from .demo import run_demo
from .parsing import parse_response


def _usage() -> str:
    return (
        "usage:\n"
        "  python3 -B -m service_discovery demo                 "
        "run deterministic CODE-229 scenario demo\n"
        "  python3 -B -m service_discovery parse '<json>'     "
        "parse and validate one shard response JSON\n"
        "  python3 -B -m service_discovery parse < response.json\n"
    )


def main(argv: Sequence[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)

    if not args or args[0] in ("demo", "run"):
        return run_demo()

    if args[0] == "parse":
        if len(args) >= 2:
            payload = args[1]
        else:
            payload = sys.stdin.read()
        try:
            response = parse_response(payload)
        except Exception as exc:  # noqa: BLE001 - CLI reports any parse failure
            print(f"PARSE_ERROR: {exc}", file=sys.stderr)
            return 1
        print(response.to_dict())
        return 0

    print(_usage(), file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
