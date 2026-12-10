"""Ad-hoc benchmarks and resource readings (not part of the test suite)."""

import json
import os
import random
import sys
import time
import tracemalloc

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import fixture
import rsjson


def bench_fixture(seeds, size):
    stream = b"".join(raw for s in seeds for raw, _ in fixture.fixture(s))
    want = sum(len(evs) for s in seeds for _, evs in fixture.fixture(s))
    chunks = [stream[i:i + size] for i in range(0, len(stream), size)]
    start = time.perf_counter()
    events = rsjson.iter_events(chunks)
    elapsed = time.perf_counter() - start
    assert len(events) == want, (len(events), want)
    print(
        "fixture waves=%d chunk=%s bytes=%d events=%d time=%.2fms"
        % (len(seeds), size, len(stream), len(events), elapsed * 1e3)
    )


def bench_resume(stream):
    worst = (0, -1)
    for cut in range(len(stream) + 1):
        reader = rsjson.RecordStream()
        reader.feed(stream[:cut])
        blob = reader.resume_blob()
        if len(blob) > worst[0]:
            worst = (len(blob), cut)
    print("worst resume blob=%d bytes at offset %d (limit %d)" % (*worst, rsjson.RESUME_LIMIT))


def bench_synthetic(count=5000):
    rng = random.Random(1)
    recs = []
    for i in range(count):
        body = json.dumps(
            {"no": i, "txt": "蓝\n光" + "x" * 20}, ensure_ascii=False, indent=1
        ).encode()
        recs.append(b"\x1e" + body + b"\n")
    big = b"".join(recs)
    tracemalloc.start()
    start = time.perf_counter()
    events = rsjson.iter_events([big])
    elapsed = time.perf_counter() - start
    _cur, peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    print(
        "synthetic bytes=%d events=%d time=%.1fms peak_py=%.2fMB"
        % (len(big), len(events), elapsed * 1e3, peak / 1e6)
    )


if __name__ == "__main__":
    for size in (1, 64, 1 << 20):
        bench_fixture([13], size)
    for size in (1, 64, 1 << 20):
        bench_fixture(list(range(13, 21)), size)
    eight = b"".join(raw for s in range(13, 21) for raw, _ in fixture.fixture(s))
    bench_resume(eight)
    bench_synthetic()
