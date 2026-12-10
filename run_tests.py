#!/usr/bin/env python3
"""Local test entry point for AI-029 (streaming RIFF stereo frame decoder).

Run with the task interpreter:

    /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python \
        run_tests.py

The suite checks the public acceptance contract in question.json:

* event kind / value / order must match ``fixture(seed)`` exactly, for
  byte-at-a-time, per-segment, random and merged I/O chunkings;
* a frame is deliverable the instant its 4th byte arrives (event maturity
  offsets from the fixture), and never before;
* while the input is still open, everything matured so far is readable --
  zero under-delivery and zero over-delivery.

Extra regression cases cover odd-sized non-audio chunks with pad bytes,
several data chunks, open-ended ``data`` chunks, and malformed containers.
"""

from __future__ import annotations

import os
import random
import struct
import sys
import time
import traceback

# ``-I`` (isolated mode) drops the script directory from sys.path, so add the
# task's own directory explicitly to reach fixture.py and solution.py.
_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import fixture as fixture_mod
import solution

PY = sys.version.split()[0]


# --------------------------------------------------------------------------
# helpers

def flat_events(parts):
    return [list(e) for _raw, events in parts for e in events]


def maturity_map(parts):
    """Map cumulative byte offset -> number of events matured at that offset."""
    out = {}
    offset = 0
    matured = 0
    for raw, events in parts:
        offset += len(raw)
        matured += len(events)
        out.setdefault(offset, matured)
    return out, offset


def mature_count(maturity, nbytes):
    """Events matured after ``nbytes`` bytes have arrived."""
    best = 0
    for offset, count in maturity.items():
        if offset <= nbytes and count > best:
            best = count
    return best


def feed_prefix(blob, nbytes, chunker):
    dec = solution.RiffPcmStreamDecoder()
    got = []
    pos = 0
    for size in chunker:
        if pos >= nbytes:
            break
        size = min(size, nbytes - pos)
        if size <= 0:
            continue
        got.extend(dec.feed(blob[pos:pos + size]))
        pos += size
    if pos < nbytes:
        got.extend(dec.feed(blob[pos:nbytes]))
    return got, dec


def check_eq(actual, expected, label):
    if actual != expected:
        for i, (a, e) in enumerate(zip(actual, expected)):
            if a != e:
                raise AssertionError(
                    "%s: first mismatch at event %d: got %r expected %r"
                    % (label, i, a, e)
                )
        raise AssertionError(
            "%s: length mismatch: got %d expected %d"
            % (label, len(actual), len(expected))
        )


# --------------------------------------------------------------------------
# tests

def test_fixture_public_sample():
    parts = fixture_mod.fixture(13)
    blob = b"".join(raw for raw, _ in parts)
    assert blob[:48].hex() == (
        "5249464678000000574156454a554e4b030000006f6464006461746160000000"
        "9c04de1417df0bf658cb48f3efdfabc2"
    ), "fixture stream prefix no longer matches the published sample"
    events = solution.decode_bytes(blob)
    assert len(events) == 24, "total event count %d != 24" % len(events)
    assert events[0] == [0, 1180, 5342], "first event %r" % (events[0],)
    check_eq(events, flat_events(parts), "fixture/whole-buffer")


def test_segment_aligned_and_bytewise():
    for seed in list(range(0, 24)) + [99, 2026]:
        parts = fixture_mod.fixture(seed)
        blob = b"".join(raw for raw, _ in parts)
        expected = flat_events(parts)

        check_eq(solution.decode_bytes(blob), expected, "seed %d whole" % seed)
        check_eq(
            solution.decode_chunks(raw for raw, _ in parts),
            expected,
            "seed %d segment-aligned" % seed,
        )
        check_eq(
            solution.decode_chunks(bytes([b]) for b in blob),
            expected,
            "seed %d bytewise" % seed,
        )


def test_random_chunkings():
    for seed in list(range(0, 12)) + [13, 21]:
        parts = fixture_mod.fixture(seed)
        blob = b"".join(raw for raw, _ in parts)
        expected = flat_events(parts)
        for trial in range(40):
            rng = random.Random(seed * 1000 + trial)
            chunks = []
            pos = 0
            while pos < len(blob):
                size = rng.choice([1, 1, 2, 3, 4, 5, 7, 13, 64])
                chunks.append(blob[pos:pos + size])
                pos += size
            check_eq(
                solution.decode_chunks(chunks),
                expected,
                "seed %d trial %d random chunking" % (seed, trial),
            )


def test_frame_maturity():
    """Every prefix yields exactly the events matured within it."""
    for seed in (13, 4, 11):
        parts = fixture_mod.fixture(seed)
        blob = b"".join(raw for raw, _ in parts)
        maturity, total = maturity_map(parts)
        expected_all = flat_events(parts)
        assert total == len(blob)

        for nbytes in range(total + 1):
            got, dec = feed_prefix(blob, nbytes, [1])
            want_n = mature_count(maturity, nbytes)
            if len(got) != want_n:
                raise AssertionError(
                    "seed %d prefix %d: got %d events, expected %d "
                    "(under/over delivery)" % (seed, nbytes, len(got), want_n)
                )
            check_eq(got, expected_all[:want_n], "seed %d prefix %d" % (seed, nbytes))
            assert dec.frame_count == want_n


def test_right_channel_last_byte_gates_frame():
    """The 4th byte alone completes the frame -- no earlier, no later."""
    parts = fixture_mod.fixture(13)
    header = parts[0][0]
    sample = parts[1][0]
    assert len(sample) == 4

    dec = solution.RiffPcmStreamDecoder()
    # header contains the 'data' chunk header, so PCM starts right after
    assert dec.feed(header) == []
    assert dec.feed(sample[:3]) == [], "frame emitted before its 4th byte"
    got = dec.feed(sample[3:])
    assert got == [[0, 1180, 5342]], "frame not emitted on 4th byte: %r" % (got,)


def test_no_holdback_within_open_data_chunk():
    """Frames must not wait for the data chunk to end."""
    parts = fixture_mod.fixture(13)
    header = parts[0][0]
    frames = [raw for raw, _ in parts[1:]]

    dec = solution.RiffPcmStreamDecoder()
    dec.feed(header)
    seen = []
    for i, raw in enumerate(frames):
        out = dec.feed(raw)
        assert len(out) == 1, "frame %d not emitted immediately: %r" % (i, out)
        seen.extend(out)
    assert len(seen) == 24

    # Explicit stall check: everything but the final byte of frame 24.
    blob = b"".join(raw for raw, _ in parts)
    got, dec = feed_prefix(blob, len(blob) - 1, [len(blob)])
    assert len(got) == 23, "expected 23 frames before final byte, got %d" % len(got)
    assert dec.feed(blob[-1:]) == [[23, 3950, 19104]]


def build_stream(chunks, *, riff_size=None, treat_data_open=False):
    """Assemble a RIFF container from (chunk_id, payload) pairs."""
    body = b"WAVE"
    for cid, payload in chunks:
        body += cid + struct.pack("<I", len(payload)) + payload
        if len(payload) & 1:
            body += b"\x00"
    if riff_size is None:
        riff_size = len(body)
    else:
        riff_size = riff_size if riff_size >= 0 else len(body)
    return b"RIFF" + struct.pack("<I", riff_size) + body


def test_odd_non_audio_chunks_and_padding():
    vals = [(1, -1), (32767, -32768), (-2, 3), (0, 0)]
    pcm = b"".join(struct.pack("<hh", l, r) for l, r in vals)
    expected = [[i, l, r] for i, (l, r) in enumerate(vals)]

    stream = build_stream([
        (b"fmt ", struct.pack("<HHIIHH", 1, 2, 44100, 176400, 4, 16)),
        (b"JUNK", b"abc"),          # odd -> pad byte
        (b"LIST", b"12345"),        # odd, longer
        (b"data", pcm),
    ])
    for chunker in ([len(stream)], [1], [3], [7, 5, 11]):
        got = solution.decode_chunks(
            (stream[i:i + c] for i, c in _iter_offsets(stream, chunker))
        )
        check_eq(got, expected, "odd chunks chunker %r" % (chunker,))

    # Same stream, fed byte by byte, and the first frame must be index 0.
    got = solution.decode_chunks(bytes([b]) for b in stream)
    assert got[0] == [0, 1, -1], "first frame after skipping: %r" % (got[0],)
    assert len(got) == len(vals)


def _iter_offsets(blob, chunker):
    pos = 0
    i = 0
    while pos < len(blob):
        size = chunker[i % len(chunker)]
        yield pos, size
        pos += size
        i += 1


def test_multiple_data_chunks_and_odd_size():
    vals_a = [(10, 20), (30, 40)]
    vals_b = [(50, 60)]
    expected = [[i, l, r] for i, (l, r) in enumerate(vals_a + vals_b)]
    stream = build_stream([
        (b"data", b"".join(struct.pack("<hh", l, r) for l, r in vals_a)),
        (b"JUNK", b"x"),                              # odd padded chunk
        (b"data", b"".join(struct.pack("<hh", l, r) for l, r in vals_b)),
    ])
    check_eq(solution.decode_bytes(stream), expected, "multiple data chunks")


def test_open_ended_data_chunk():
    """Live streams often declare data size 0xFFFFFFFF."""
    vals = [(100, -100), (5, 6), (-7, -8)]
    pcm = b"".join(struct.pack("<hh", l, r) for l, r in vals)
    header = b"RIFF" + struct.pack("<I", 0xFFFFFFFF) + b"WAVE" + \
        b"fmt " + struct.pack("<I", 16) + struct.pack("<HHIIHH", 1, 2, 44100, 176400, 4, 16) + \
        b"data" + struct.pack("<I", 0xFFFFFFFF)

    dec = solution.RiffPcmStreamDecoder()
    dec.feed(header)
    got = []
    for i, (l, r) in enumerate(vals):
        out = dec.feed(struct.pack("<hh", l, r))
        assert out == [[i, l, r]], "open data chunk frame %d: %r" % (i, out)
        got.extend(out)
    assert dec.feed(b"") == []
    assert len(got) == len(vals)
    assert not dec.done, "open-ended data chunk should keep reading"


def test_drop_incomplete_tail():
    vals = [(1, 2), (3, 4)]
    pcm = b"".join(struct.pack("<hh", l, r) for l, r in vals) + b"\x99\x98"
    stream = build_stream([(b"data", pcm)], riff_size=len(pcm) + 16)
    dec = solution.RiffPcmStreamDecoder()
    got = dec.feed(stream)
    assert got == [[0, 1, 2], [1, 3, 4]], "incomplete tail produced events: %r" % (got,)
    assert dec.finish() == []
    assert dec.frame_count == 2


def test_odd_sized_data_chunk():
    """An odd data size has a pad byte, and its 1..3 stray tail bytes are noise."""
    vals = [(7, 8), (9, -10)]
    pcm = b"".join(struct.pack("<hh", l, r) for l, r in vals) + b"\x01\x02\x03"
    assert len(pcm) & 1
    expected = [[0, 7, 8], [1, 9, -10]]
    stream = build_stream([
        (b"data", pcm),                     # odd payload -> trailing pad byte
        (b"JUNK", b"zz"),
        (b"data", struct.pack("<hh", 11, 12)),
    ])
    expected.append([2, 11, 12])
    for chunker in ([len(stream)], [1], [2, 3, 5]):
        got = solution.decode_chunks(
            (stream[i:i + c] for i, c in _iter_offsets(stream, chunker))
        )
        check_eq(got, expected, "odd data chunk chunker %r" % (chunker,))


def test_declared_size_not_yet_reached_stall():
    """Stall mid-data-chunk: everything arrived is already published."""
    vals = [(-1, 1), (-2, 2), (-3, 3), (-4, 4)]
    pcm = b"".join(struct.pack("<hh", l, r) for l, r in vals)
    stream = build_stream([(b"data", pcm)])
    dec = solution.RiffPcmStreamDecoder()
    head = stream[:len(stream) - len(pcm)]      # container + data header only
    assert dec.feed(head) == []
    got = []
    for i, (l, r) in enumerate(vals):
        out = dec.feed(struct.pack("<hh", l, r))
        assert out == [[i, l, r]], "stalled data chunk frame %d: %r" % (i, out)
        got.extend(out)
    assert len(got) == len(vals)
    assert not dec.done, "decoder must stay open until the data size is reached"
    assert dec.feed(b"") == [], "empty feed must never invent events"


def test_truncated_stream_keeps_emitted_frames():
    """A stream cut short inside data keeps the frames it did deliver."""
    vals = [(-32768, 32767), (0, 0), (123, -456)]
    pcm = b"".join(struct.pack("<hh", l, r) for l, r in vals)
    stream = build_stream([(b"data", pcm)])
    cut = stream[:len(stream) - 3]              # last frame loses its 4th byte
    dec = solution.RiffPcmStreamDecoder()
    got = dec.feed(cut)
    check_eq(got, [[0, -32768, 32767], [1, 0, 0]], "truncated stream")
    dec.finish()
    assert dec.frame_count == 2


def test_bad_container():
    dec = solution.RiffPcmStreamDecoder()
    try:
        dec.feed(b"NOPE" + b"\x00" * 32)
    except solution.RiffFormatError:
        pass
    else:
        raise AssertionError("non-RIFF stream was accepted")


def test_feed_after_finish_rejected():
    dec = solution.RiffPcmStreamDecoder()
    dec.feed(b"RIFF\x00\x00\x00\x00WAVE")
    dec.finish()
    try:
        dec.feed(b"data")
    except ValueError:
        return
    raise AssertionError("feed() after finish() was accepted")


def test_throughput_sanity():
    n = 200_000
    rng = random.Random(0)
    pcm = bytearray()
    for _ in range(n):
        pcm += struct.pack("<hh", rng.randrange(-32768, 32768),
                           rng.randrange(-32768, 32768))
    stream = build_stream([(b"data", bytes(pcm))])
    start = time.perf_counter()
    dec = solution.RiffPcmStreamDecoder()
    count = 0
    pos = 0
    while pos < len(stream):
        count += len(dec.feed(stream[pos:pos + 65536]))
        pos += 65536
    elapsed = time.perf_counter() - start
    assert count == n, "throughput run emitted %d/%d" % (count, n)
    # generous ceiling; guards accidental quadratic buffer handling
    assert elapsed < 5.0, "decoding %d frames took %.2fs" % (n, elapsed)
    return n, elapsed


def test_callback():
    events = []
    dec = solution.RiffPcmStreamDecoder(on_frame=events.append)
    parts = fixture_mod.fixture(13)
    dec.feed(parts[0][0])
    for raw, _ in parts[1:]:
        dec.feed(raw)
    check_eq(events, flat_events(parts), "on_frame callback")


def test_cli_fixture_and_stdin():
    """The CLI path must behave identically for --fixture and piped stdin."""
    import json
    import subprocess

    script = os.path.join(_HERE, "solution.py")
    expected = flat_events(fixture_mod.fixture(13))
    want = "".join(json.dumps(e, separators=(",", ":")) + "\n" for e in expected)

    out = subprocess.run(
        [sys.executable, "-I", script, "--fixture", "13"],
        capture_output=True, text=True, check=True,
    )
    assert out.stdout == want, "--fixture CLI output mismatch"
    assert out.stderr == "", "--fixture CLI wrote to stderr: %r" % out.stderr

    blob = b"".join(raw for raw, _ in fixture_mod.fixture(13))
    for chunk_size in ("1", "3", "1000"):
        out = subprocess.run(
            [sys.executable, "-I", script, "--chunk-size", chunk_size],
            input=blob, capture_output=True, check=True,
        )
        assert out.stdout.decode() == want, \
            "stdin CLI (chunk %s) output mismatch" % chunk_size


def test_iter_events_lazy_pull():
    """iter_events must pull one chunk at a time, emitting before asking for more."""
    parts = fixture_mod.fixture(13)
    expected = flat_events(parts)
    pulled = []

    def source():
        for raw, _ in parts:
            pulled.append(len(raw))
            yield raw

    got = []
    for event in solution.iter_events(source()):
        got.append(event)
        # Chunk 0 is the container header (no frame); every later chunk is one
        # frame.  So after event k exactly k+1 chunks may have been pulled --
        # never the whole source up front.
        assert len(pulled) == len(got) + 1, (
            "iter_events pulled %d chunks for %d events" % (len(pulled), len(got))
        )

    check_eq(got, expected, "iter_events")


def test_bytes_like_inputs_and_aliases():
    """memoryview/bytearray inputs and the push/feed_eof aliases behave alike."""
    parts = fixture_mod.fixture(13)
    blob = b"".join(raw for raw, _ in parts)
    expected = flat_events(parts)

    for wrap in (bytearray, memoryview, bytes):
        dec = solution.RiffPcmStreamDecoder()
        got = []
        for raw, _ in parts:
            got.extend(dec.feed(wrap(raw)))
        check_eq(got, expected, "input type %s" % wrap.__name__)

    dec = solution.RiffPcmStreamDecoder()
    got = []
    for raw, _ in parts:
        got.extend(dec.push(raw))
    assert dec.feed_eof() == []
    check_eq(got, expected, "push/feed_eof aliases")
    assert dec.done and dec.closed and dec.frame_count == len(expected)


def test_decode_stream_file_object():
    import io

    parts = fixture_mod.fixture(13)
    blob = b"".join(raw for raw, _ in parts)
    expected = flat_events(parts)

    got = solution.decode_stream(io.BytesIO(blob), chunk_size=5)
    check_eq(got, expected, "decode_stream(BytesIO, 5)")

    collected = []
    out = solution.decode_stream(
        io.BytesIO(blob), chunk_size=1,
        on_frame=collected.append, collect=False,
    )
    assert out is None
    check_eq(collected, expected, "decode_stream(on_frame only)")

    assert isinstance(solution.make_decoder(), solution.RiffPcmStreamDecoder)


def test_module_level_entry_points():
    parts = fixture_mod.fixture(13)
    expected = flat_events(parts)
    blob = b"".join(raw for raw, _ in parts)

    check_eq(solution.decode(parts), expected, "decode(list)")
    check_eq(solution.decode(raw for raw, _ in parts), expected, "decode(generator)")
    check_eq(solution.decode_bytes(blob), expected, "decode_bytes")
    check_eq(solution.decode_bytes(parts), expected, "decode_bytes(fixture parts)")
    check_eq(solution.decode_chunks([blob]), expected, "decode_chunks")

    solution.reset()
    got = []
    for raw, _ in parts:
        got.extend(solution.feed(raw))
    solution.finish()
    check_eq(got, expected, "module-level feed")
    # after finish() the default stream is gone; the next feed starts fresh
    assert solution.feed(b"") == [], "new default stream should emit nothing"


# --------------------------------------------------------------------------

TESTS = [
    ("fixture public sample (48-byte prefix / first event / 24 events)", test_fixture_public_sample),
    ("segment-aligned, bytewise and whole-buffer feeds", test_segment_aligned_and_bytewise),
    ("random I/O chunkings over several seeds", test_random_chunkings),
    ("frame maturity at every byte prefix (independent deadline)", test_frame_maturity),
    ("4th byte gates the frame (right channel tail)", test_right_channel_last_byte_gates_frame),
    ("no hold-back while the data chunk is still open", test_no_holdback_within_open_data_chunk),
    ("odd-sized non-audio chunks, pad bytes, index starts at 0", test_odd_non_audio_chunks_and_padding),
    ("multiple data chunks incl. odd-sized payload", test_multiple_data_chunks_and_odd_size),
    ("open-ended data chunk (size 0xFFFFFFFF)", test_open_ended_data_chunk),
    ("incomplete trailing frame dropped", test_drop_incomplete_tail),
    ("odd-sized data chunk with pad + stray tail bytes", test_odd_sized_data_chunk),
    ("stall inside data chunk: arrived frames already published",
     test_declared_size_not_yet_reached_stall),
    ("truncated stream keeps delivered frames", test_truncated_stream_keeps_emitted_frames),
    ("non-RIFF container rejected", test_bad_container),
    ("feed() after finish() rejected", test_feed_after_finish_rejected),
    ("on_frame callback parity", test_callback),
    ("bytes-like inputs and push/feed_eof aliases", test_bytes_like_inputs_and_aliases),
    ("iter_events pulls lazily, one chunk per event", test_iter_events_lazy_pull),
    ("decode_stream over a file object", test_decode_stream_file_object),
    ("module-level decode/feed entry points", test_module_level_entry_points),
    ("CLI parity: --fixture and piped stdin", test_cli_fixture_and_stdin),
    ("throughput sanity (200k frames)", test_throughput_sanity),
]


def main():
    print("python  :", PY)
    print("fixture :", fixture_mod.__file__)
    print("solution:", solution.__file__)
    print()
    failures = 0
    for name, fn in TESTS:
        start = time.perf_counter()
        try:
            extra = fn()
        except Exception:
            failures += 1
            print("FAIL  %s" % name)
            traceback.print_exc()
            print()
            continue
        dt = (time.perf_counter() - start) * 1000
        note = ""
        if isinstance(extra, tuple):
            note = "  (%.1f ms, %d frames)" % (extra[1] * 1000, extra[0])
        print("ok    %-62s %7.1f ms%s" % (name, dt, note))
    print()
    if failures:
        print("%d test(s) failed" % failures)
        return 1
    print("all %d tests passed" % len(TESTS))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
