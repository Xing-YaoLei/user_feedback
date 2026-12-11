"""Command-line consumer for the P08 wire format (sample-sized streams).

Replays a wire stream from ``P08.py`` through the streaming parser and prints
the events it produced, so the result can be compared with the generator's
``events`` list::

    /Users/.../runtime/bin/python -I consume.py 4 17
    /Users/.../runtime/bin/python -I consume.py 4 17 --check

``--check`` compares against the generator's expected events and exits
non-zero on any divergence.
"""

from __future__ import annotations

import argparse
import json
import os
import random
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import P08  # noqa: E402
import stream_parser as sp  # noqa: E402


def main():
    cli = argparse.ArgumentParser()
    cli.add_argument("records", type=int, nargs="?", default=4)
    cli.add_argument("seed", type=int, nargs="?", default=17)
    cli.add_argument("--chunk", type=int, default=0,
                     help="feed size in bytes (0 = one whole chunk, 1 = per byte)")
    cli.add_argument("--check", action="store_true",
                     help="compare against P08.py's expected events")
    args = cli.parse_args()

    example = P08.json_project(random.Random(args.seed), args.records)
    wire = bytes(example.data)
    expected = [[pos, list(ev)] for pos, ev in example.events]

    parser = sp.Parser()
    produced: list = []
    if args.chunk <= 0:
        produced.extend(parser.feed(wire))
    else:
        for i in range(0, len(wire), args.chunk):
            produced.extend(parser.feed(wire[i:i + args.chunk]))
    parser.finish()
    produced = [[pos, list(ev)] for pos, ev in produced]

    print(json.dumps(produced, ensure_ascii=False))

    if args.check:
        if produced == expected:
            print(f"OK: {len(wire)} bytes, {len(produced)} events", file=sys.stderr)
            return 0
        print("MISMATCH", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
