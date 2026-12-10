#!/usr/bin/env python3
"""Resource probe for AI-029: peak RSS and throughput on a long stream.

Run with:
    <runtime>/bin/python -I bench.py
"""

from __future__ import annotations

import os
import resource
import struct
import sys
import time

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import solution


def build(n, left, right):
    frame = struct.pack("<hh", left, right)
    pcm_len = 4 * n
    head = (
        b"RIFF" + struct.pack("<I", 4 + 8 + pcm_len) + b"WAVE"
        + b"data" + struct.pack("<I", pcm_len)
    )
    return head + frame * n


def run(n=1_000_000, block=4096, left=-1234, right=5678):
    blob = build(n, left, right)
    dec = solution.RiffPcmStreamDecoder()
    start = time.perf_counter()
    count = 0
    pos = 0
    total = len(blob)
    while pos < total:
        count += len(dec.feed(blob[pos:pos + block]))
        pos += block
    elapsed = time.perf_counter() - start
    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    if sys.platform == "darwin":
        peak_mib = peak / 1024 / 1024
    else:
        peak_mib = peak / 1024
    print("frames emitted : %d" % count)
    print("expected       : %d" % n)
    print("bytes fed      : %d" % total)
    print("block size     : %d B" % block)
    print("elapsed        : %.3f s" % elapsed)
    print("throughput     : %.2f M frames/s" % (count / elapsed / 1e6))
    print("input rate     : %.1f MiB/s" % (total / elapsed / 1024 / 1024))
    print("peak RSS       : %.1f MiB" % peak_mib)
    assert count == n
    return count, elapsed, peak_mib


def run_streamed(n=4_000_000, block=4096, left=-1234, right=5678):
    """Feed a long stream without ever materialising it, to bound memory."""
    frame = struct.pack("<hh", left, right)
    block_frames = max(1, block // 4)
    head = (
        b"RIFF" + struct.pack("<I", 4 + 8 + 4 * n) + b"WAVE"
        + b"data" + struct.pack("<I", 4 * n)
    )

    dec = solution.RiffPcmStreamDecoder()
    start = time.perf_counter()
    count = len(dec.feed(head))
    remaining = n
    while remaining:
        k = min(block_frames, remaining)
        count += len(dec.feed(frame * k))
        remaining -= k
    elapsed = time.perf_counter() - start
    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    peak_mib = peak / 1024 / 1024 if sys.platform == "darwin" else peak / 1024
    print("--- streamed (no whole-blob copy) ---")
    print("frames emitted : %d" % count)
    print("bytes produced : %d" % (len(head) + 4 * n))
    print("elapsed        : %.3f s" % elapsed)
    print("throughput     : %.2f M frames/s" % (count / elapsed / 1e6))
    print("peak RSS       : %.1f MiB" % peak_mib)
    assert count == n
    assert peak_mib < 200, "decoder retained too much: %.1f MiB" % peak_mib
    return count, elapsed, peak_mib


if __name__ == "__main__":
    run()
    run_streamed()
