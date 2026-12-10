#!/usr/bin/env python3
"""Extra stress/fuzz probe (not part of the graded suite).

    <runtime>/bin/python -I stress.py
"""

from __future__ import annotations

import os
import random
import struct
import sys
import time

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import fixture as fixture_mod
import solution


def bytewise_stress(n=200_000):
    frame = struct.pack("<hh", 1, -1)
    pcm_len = 4 * n
    head = (b"RIFF" + struct.pack("<I", 4 + 8 + pcm_len) + b"WAVE"
            + b"JUNK" + struct.pack("<I", 3) + b"odd\x00"
            + b"data" + struct.pack("<I", pcm_len))
    dec = solution.RiffPcmStreamDecoder()
    start = time.perf_counter()
    count = 0
    for b in head:
        count += len(dec.feed(bytes([b])))
    block = frame * min(n, 512)
    remaining = n
    while remaining:
        k = min(512, remaining)
        for b in (frame * k):
            count += len(dec.feed(bytes([b])))
        remaining -= k
    elapsed = time.perf_counter() - start
    total = len(head) + pcm_len
    print("bytewise: %d frames, %d bytes, %.3f s, %.2f MiB/s, %.0f frames/s"
          % (count, total, elapsed, total / elapsed / 1024 / 1024,
             count / elapsed))
    assert count == n
    # 400k single-byte feed() calls must stay well sub-linear-ish (< 20 s)
    assert elapsed < 20.0, "byte-wise feeding looks super-linear: %.2fs" % elapsed


def garbage_fuzz(rounds=300):
    rng = random.Random(4242)
    for i in range(rounds):
        parts = fixture_mod.fixture(rng.randrange(50))
        blob = bytearray(b"".join(raw for raw, _ in parts))
        # corrupt a random slice, then make sure no exception escapes and no
        # more events than frames could possibly exist are reported
        if i % 3 == 0:
            at = rng.randrange(len(blob))
            blob[at:at + 3] = bytes(rng.randrange(256) for _ in range(3))
        dec = solution.RiffPcmStreamDecoder()
        pos = 0
        events = []
        try:
            while pos < len(blob):
                step = rng.randrange(1, 9)
                events.extend(dec.feed(bytes(blob[pos:pos + step])))
                pos += step
        except solution.RiffFormatError:
            continue
        dec.finish()
        assert len(events) <= len(blob) // 4 + 1, "impossible event count"
        for k, ev in enumerate(events):
            assert ev[0] == k, "frame indices must be dense from 0: %r" % (ev,)
            assert -32768 <= ev[1] <= 32767 and -32768 <= ev[2] <= 32767
    print("garbage fuzz: %d rounds ok" % rounds)


def pure_garbage():
    rng = random.Random(7)
    for _ in range(200):
        n = rng.randrange(0, 4000)
        blob = bytes(rng.randrange(256) for _ in range(n))
        dec = solution.RiffPcmStreamDecoder()
        try:
            dec.feed(blob)
        except solution.RiffFormatError:
            pass
        dec.finish()
    # a valid header followed by garbage chunk ids must not hang or crash
    rng = random.Random(8)
    for _ in range(200):
        body = b"WAVE" + bytes(rng.randrange(256) for _ in range(rng.randrange(0, 500)))
        blob = b"RIFF" + struct.pack("<I", len(body)) + body
        dec = solution.RiffPcmStreamDecoder()
        dec.feed(blob)
        dec.finish()
    print("pure garbage: 400 rounds ok")


if __name__ == "__main__":
    bytewise_stress()
    garbage_fuzz()
    pure_garbage()
    print("stress ok")
