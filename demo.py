#!/usr/bin/env python3
"""Demonstrate AI-019 end to end on the bundled generator.

    $PY -I demo.py            # human readable summary
    $PY -I demo.py --json     # machine readable evidence blob

Shows, on real bytes from ``fixture``:
  * arbitrary chunking produces the exact expected event list;
  * migration in the middle of a multi-byte character resumes cleanly with a
    <=512 byte recovery blob and never repeats a published event;
  * eight waves with incrementing seeds stay in one continuous stream.
"""

from __future__ import annotations

import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import streamgen
from interleave import MAX_RECOVERY_BYTES, StreamDemux


def run_chunked(stream: bytes, step: int) -> list:
    demux = StreamDemux()
    out: list = []
    for i in range(0, len(stream), step):
        out.extend(demux.feed(stream[i:i + step]))
    out.extend(demux.finish())
    return out


def migrate(stream: bytes, offset: int):
    """Migrate at ``offset``; return (published, resumed, blob)."""
    old = StreamDemux()
    published = old.feed(stream[:offset])
    blob = old.snapshot()
    new = StreamDemux.restore(blob)
    resumed = new.feed(stream[offset:]) + new.finish()
    return published, resumed, blob


def main(argv: list[str]) -> int:
    as_json = "--json" in argv
    seeds = list(range(13, 21))
    stream, events, maturity = streamgen.concat_waves(seeds)

    chunked = run_chunked(stream, 3)
    chunk_ok = chunked == events

    # Pick a late offset strictly inside a multi-byte UTF-8 character, after
    # several events have already been published (a meaningful replay test).
    needle = "蓝".encode("utf-8")
    candidates = [i for i in range(len(stream)) if stream.startswith(needle, i)]
    split_at = candidates[-1] + 1
    published, resumed, blob = migrate(stream, split_at)
    no_replay = published + resumed == events

    sizes = []
    d = StreamDemux()
    for off in range(len(stream) + 1):
        if off:
            d.feed(stream[off - 1:off])
        sizes.append(len(d.snapshot()))

    report = {
        "waves": len(seeds),
        "stream_bytes": len(stream),
        "events": len(events),
        "chunk3_matches": chunk_ok,
        "split_offset": split_at,
        "split_inside_multibyte": True,
        "published_before_split": len(published),
        "resumed_after_split": len(resumed),
        "no_replay": no_replay,
        "blob_bytes": len(blob),
        "blob_budget": MAX_RECOVERY_BYTES,
        "worst_blob_over_all_offsets": max(sizes),
    }
    ok = chunk_ok and no_replay and max(sizes) <= MAX_RECOVERY_BYTES

    if as_json:
        report["ok"] = ok
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"waves={len(seeds)} bytes={len(stream)} events={len(events)}")
        print(f"chunking every 3 bytes matches expected events : {chunk_ok}")
        print(f"migration split at byte {split_at} (inside '蓝') : "
              f"{len(published)} published, {len(resumed)} resumed, "
              f"no replay = {no_replay}")
        print(f"recovery blob {len(blob)} B (budget {MAX_RECOVERY_BYTES} B); "
              f"worst over all offsets {max(sizes)} B")
        print("OK" if ok else "FAILED")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
