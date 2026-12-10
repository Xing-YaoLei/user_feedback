"""Measure snapshot size, memory and throughput for AI-019.

Run with the pinned interpreter, from the workspace root::

    $PY -I tools/measure.py
"""

from __future__ import annotations

import os
import sys
import time
import tracemalloc

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import streamgen
from interleave import MAX_RECOVERY_BYTES, StreamDemux


def worst_snapshot(stream: bytes) -> tuple[int, int]:
    best = -1
    at = -1
    d = StreamDemux()
    prev = 0
    for off in range(1, len(stream) + 1):
        d.feed(stream[prev:off])
        prev = off
        blob = d.snapshot()
        if len(blob) > best:
            best, at = len(blob), off
    return best, at


def main() -> int:
    one = streamgen.wave(13)[0]
    eight = streamgen.concat_waves(range(13, 21))[0]

    size1, at1 = worst_snapshot(one)
    print(f"one wave   : {len(one):5d} bytes, worst snapshot {size1:3d} B at offset {at1}")
    size8, at8 = worst_snapshot(eight)
    print(f"eight waves: {len(eight):5d} bytes, worst snapshot {size8:3d} B at offset {at8}")
    print(f"budget     : {MAX_RECOVERY_BYTES} B, headroom {MAX_RECOVERY_BYTES - max(size1, size8)} B")
    assert size1 <= MAX_RECOVERY_BYTES and size8 <= MAX_RECOVERY_BYTES

    # Throughput: feed the 8-wave stream one byte at a time, then all at once.
    t0 = time.perf_counter()
    d = StreamDemux()
    events = 0
    for b in eight:
        events += len(d.feed(bytes((b,))))
    events += len(d.finish())
    t1 = time.perf_counter()
    print(f"byte-wise  : {events} events in {t1 - t0:.3f}s "
          f"({len(eight) / (t1 - t0) / 1e3:.1f} kB/s)")

    tracemalloc.start()
    d = StreamDemux()
    d.feed(eight)
    cur, peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    print(f"memory     : current {cur} B, peak {peak} B for a {len(eight)} B stream")
    print("OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
