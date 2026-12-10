#!/usr/bin/env python3
"""Local test entry point for AI-018 (resumable SSE parser).

Run with the interpreter required by the task:

    /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python \
        -I run_tests.py

The script checks the public acceptance conditions against the bundled
``fixture.py`` generator, prints the actual observed output plus resource
readings, and exits non-zero on any failure.  It only uses the Python 3.11
standard library.
"""

from __future__ import annotations

import random
import resource
import sys
import time
import tracemalloc

# ``python -I`` (required by the task) does not put the script directory on
# sys.path, so add this task's own directory explicitly.
_HERE = __import__("os").path.dirname(__import__("os").path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import fixture  # noqa: E402
import sse  # noqa: E402

SEED_BASE = 13
WAVES = 8
MAX_STATE_BYTES = 256

# --------------------------------------------------------------------- harness

_results: "list[tuple[str, bool, str]]" = []


def check(name: str, fn) -> None:
    try:
        detail = fn() or ""
        ok = True
    except AssertionError as exc:
        detail, ok = str(exc), False
    except Exception as exc:  # noqa: BLE001 - report any failure, keep going
        detail, ok = f"{type(exc).__name__}: {exc}", False
    _results.append((name, ok, detail))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f" -- {detail}" if detail else ""))


# --------------------------------------------------------------------- helpers


def wave_stream(seed: int):
    """Return (bytes, expected_events, maturity_positions) for one wave.

    Each part of ``fixture(seed)`` is (raw, events).  A wave's expected
    events are those emitted by all parts in order.  A maturity position is
    the earliest byte offset at which the event is observable through
    ``feed``: for a blank line terminated by LF that is the offset just
    after the LF; for CRLF the CR alone already terminates the empty line,
    so it is one byte earlier.
    """

    parts = fixture.fixture(seed)
    stream = b""
    expected: "list[tuple[str, str]]" = []
    maturity: "list[int]" = []
    for raw, events in parts:
        pos = len(stream) + len(raw)
        if events:
            # ``raw`` is exactly the event terminator (LF or CRLF).
            assert raw in (b"\n", b"\r\n"), raw
            if raw == b"\r\n":
                pos -= 1
        stream += raw
        expected.extend(events)
        if events:
            maturity.append(pos)
    return stream, expected, maturity


def collect(chunks, last_event_id: str = ""):
    parser = sse.SseParser(last_event_id)
    out = []
    for chunk in chunks:
        out.extend(e.as_tuple() for e in parser.feed(chunk))
    return out


def assert_pairs(got, want, where: str) -> None:
    assert len(got) == len(want), f"{where}: count {len(got)} != {len(want)}"
    for i, (g, w) in enumerate(zip(got, want)):
        gt = tuple(g) if isinstance(g, (tuple, list)) else g
        wt = tuple(w) if isinstance(w, (tuple, list)) else w
        assert gt == wt, f"{where}: event {i} {g!r} != {w!r}"


def random_chunks(data: bytes, rng: random.Random):
    """Split ``data`` into arbitrary chunks, including empty ones."""

    out = []
    pos = 0
    while pos < len(data):
        if rng.random() < 0.15:
            out.append(b"")  # an empty read must be a no-op
        step = rng.choice([1, 1, 2, 3, 5, 8, 13, 21, 34, 55, 89, 144])
        out.append(data[pos : pos + step])
        pos += step
    if rng.random() < 0.5:
        out.append(b"")
    return out


# ----------------------------------------------------------------------- tests


def test_fixture_whole() -> str:
    """fixture(seed) parsed in one chunk matches item by item, for many seeds."""

    total = 0
    for seed in range(0, 41):
        stream, expected, _ = wave_stream(seed)
        if seed == SEED_BASE:
            assert tuple(expected[0]) == ("13", "蓝 光4243\ntail"), expected[0]
            assert len(expected) == 11, len(expected)
        got = collect([stream])
        assert_pairs(got, expected, f"seed {seed}")
        got = sse.parse_pairs(stream)
        assert_pairs(got, expected, f"seed {seed} parse_pairs")
        total += len(expected)
    # The task's public sample: first 48 bytes of the seed-13 stream.
    sample = bytes.fromhex(
        "3a6865617274626561740a69643a2031330a646174613a20e8939d20e58589343234330a"
        "646174613a207461696c0a0a"
    )
    assert sample == wave_stream(SEED_BASE)[0][:48]
    return f"41 seeds, {total} events"


def test_chunkings() -> str:
    """Byte-wise, fixed-size, and randomised chunkings all match."""

    rounds = 0
    for seed in range(0, 25):
        stream, expected, _ = wave_stream(seed)
        got = collect([bytes([b]) for b in stream])
        assert_pairs(got, expected, f"seed {seed} byte-wise")
        for size in (2, 3, 7, 16, 64, 255, 1024):
            got = collect(stream[i : i + size] for i in range(0, len(stream), size))
            assert_pairs(got, expected, f"seed {seed} chunk {size}")
            rounds += 1
        rng = random.Random(seed ^ 0x5EED)
        for _ in range(25):
            got = collect(random_chunks(stream, rng))
            assert_pairs(got, expected, f"seed {seed} random")
            rounds += 1
    return f"{rounds} chunking runs"


def test_crlf_split_boundary() -> str:
    """Splitting exactly between CR and LF yields no empty event and no lost line."""

    stream, expected, _ = wave_stream(SEED_BASE)
    splits = 0
    for i in range(len(stream)):
        if stream[i] == 0x0D and i + 1 < len(stream) and stream[i + 1] == 0x0A:
            got = collect([stream[: i + 1], stream[i + 1 :]])
            assert_pairs(got, expected, f"split after CR at {i}")
            splits += 1
    # Also the reverse framing: CR is last byte of a chunk, LF starts the next.
    for i in range(len(stream) - 1):
        if stream[i] == 0x0D:
            got = collect([stream[:i], stream[i : i + 1], stream[i + 1 :]])
            assert_pairs(got, expected, f"lone CR at {i}")
            splits += 1
    return f"{splits} CR/LF split points"


def test_immediacy() -> str:
    """At every maturity byte the event is visible; one byte earlier it is not.

    This is the "input still open, upstream paused" condition: zero
    under-published and zero over-published events for the bytes received.
    """

    checked = 0
    for seed in range(0, 15):
        stream, expected, maturity = wave_stream(seed)
        for k, pos in enumerate(maturity):
            assert stream[pos - 1 : pos] in (b"\n", b"\r"), stream[pos - 1 : pos]
            # Re-feed from scratch per position keeps the check independent.
            prefix_parser = sse.SseParser()
            early = [e.as_tuple() for e in prefix_parser.feed(stream[: pos - 1])]
            assert len(early) == k, f"seed {seed} before maturity {k}: {len(early)} != {k}"
            assert_pairs(early, expected[:k], f"seed {seed} prefix before {k}")
            at = [e.as_tuple() for e in prefix_parser.feed(stream[pos - 1 : pos])]
            assert len(at) == 1 and at[0] == tuple(expected[k]), (
                f"seed {seed} at maturity {k}: {at!r} != {expected[k]!r}"
            )
            full = [e.as_tuple() for e in prefix_parser.feed(stream[pos:])]
            assert_pairs(full, expected[k + 1 :], f"seed {seed} suffix after {k}")
            checked += 1
    return f"{checked} maturity positions"


def test_resume_every_offset() -> str:
    """Migrate at every byte offset of a wave; published events never repeat."""

    stream, expected, _ = wave_stream(SEED_BASE)
    worst = 0
    for cut in range(len(stream) + 1):
        a = sse.SseParser()
        first = [e.as_tuple() for e in a.feed(stream[:cut])]
        blob = a.snapshot()
        assert len(blob) <= MAX_STATE_BYTES, f"cut {cut}: blob {len(blob)} bytes"
        worst = max(worst, len(blob))
        b = sse.SseParser.restore(blob)  # only the blob and the remaining input
        second = [e.as_tuple() for e in b.feed(stream[cut:])]
        combined = first + second
        assert_pairs(combined, expected, f"cut {cut}")
        # No re-publication: the split point partitions the event list.
        assert combined == first + second
    return f"{len(stream) + 1} offsets, worst blob {worst} bytes"


def test_eight_waves_continuous() -> str:
    """Eight full logical waves with increasing seeds, numbered continuously."""

    stream = b""
    expected: "list[tuple[str, str]]" = []
    for j in range(WAVES):
        seed = SEED_BASE + j
        s, exp, _ = wave_stream(seed)
        stream += s
        expected.extend(exp)
    assert len(expected) == 11 * WAVES, len(expected)
    got = collect([stream])
    assert_pairs(got, expected, "8 waves whole")

    # "序号按整流连续计算": the concatenation must be one uninterrupted
    # event sequence -- exactly 11 events per wave, in order, no duplicates
    # at the wave seams.  (Ids restart per wave because each wave's first
    # part carries an explicit id line, so they are not numerically monotone;
    # the *order* is what stays continuous.)
    assert len(got) == 11 * WAVES, len(got)
    for j in range(WAVES):
        assert got[11 * j : 11 * (j + 1)] == [tuple(e) for e in expected[11 * j : 11 * (j + 1)]]

    # Migrate at a spread of offsets, including CR/LF interiors.
    rng = random.Random(20261211)
    cuts = sorted({0, len(stream)} | {rng.randrange(len(stream) + 1) for _ in range(300)})
    # Force the interesting offsets: every CR and every LF byte.
    cuts += [i for i, b in enumerate(stream) if b in (0x0D, 0x0A)]
    cuts = sorted(set(c for c in cuts if 0 <= c <= len(stream)))
    worst = 0
    for cut in cuts:
        a = sse.SseParser()
        first = [e.as_tuple() for e in a.feed(stream[:cut])]
        blob = a.snapshot()
        assert len(blob) <= MAX_STATE_BYTES, f"cut {cut}: blob {len(blob)} bytes"
        worst = max(worst, len(blob))
        b = sse.SseParser.restore(blob)
        second = [e.as_tuple() for e in b.feed(stream[cut:])]
        assert_pairs(first + second, expected, f"8-wave cut {cut}")
    return f"{len(stream)} bytes, {len(expected)} events, {len(cuts)} cuts, worst blob {worst}"


def test_multi_migration() -> str:
    """Repeated migration every few bytes keeps ids, bodies and order intact."""

    stream = b""
    expected: "list[tuple[str, str]]" = []
    for j in range(WAVES):
        s, exp, _ = wave_stream(SEED_BASE + j)
        stream += s
        expected.extend(exp)

    for step in (1, 2, 3, 7, 16, 33, 64, 128):
        parser = sse.SseParser()
        got = []
        pos = 0
        worst = 0
        while pos < len(stream):
            blob = parser.snapshot()
            assert len(blob) <= MAX_STATE_BYTES
            worst = max(worst, len(blob))
            parser = sse.SseParser.restore(blob)
            got.extend(e.as_tuple() for e in parser.feed(stream[pos : pos + step]))
            pos += step
        assert_pairs(got, expected, f"migrate every {step}")
    return "steps 1,2,3,7,16,33,64,128"


def test_restore_validation() -> str:
    """A corrupted or truncated blob is rejected, not silently misparsed."""

    parser = sse.SseParser()
    parser.feed(b"id: 9\ndata: hello\n")
    blob = parser.snapshot()
    assert sse.SseParser.restore(blob).pending_body == b"hello"

    flipped_payload = bytearray(blob)
    flipped_payload[6] ^= 0x01  # inside the payload region
    flipped_crc = bytearray(blob)
    flipped_crc[-1] ^= 0xFF
    flipped_magic = bytearray(blob)
    flipped_magic[0] ^= 0xFF
    unknown_enc = bytearray(blob)
    unknown_enc[4] = 0x7F

    bad_blobs = {
        "too short": b"SS",
        "empty": b"",
        "truncated body": blob[:-1],
        "truncated header": blob[:4],
        "bad magic": bytes(flipped_magic),
        "flipped payload bit": bytes(flipped_payload),
        "flipped crc": bytes(flipped_crc),
        "unknown encoding": bytes(unknown_enc),
    }
    for label, bad in bad_blobs.items():
        try:
            sse.SseParser.restore(bad)
        except sse.StateError:
            continue
        raise AssertionError(f"corrupt blob accepted ({label}): {bad!r}")

    # A valid blob is exactly reproducible and re-serialisable.
    assert sse.SseParser.restore(blob).snapshot() == blob
    return f"{len(bad_blobs)} corrupt blobs rejected, round-trip stable"


def test_protocol_edges() -> str:
    """Comments, multi-line bodies, id carry-over, empty id, event type, CR-only."""

    # Comment before data, multi-line body, no id -> inherit.
    data = b":ping\ndata: one\ndata: two\n\n"
    got = sse.parse_pairs(data)
    assert got == [("", "one\ntwo")], got

    data = b"id: 5\ndata: a\n\ndata: b\n\n:idle\n\n"
    assert sse.parse_pairs(data) == [("5", "a"), ("5", "b")], sse.parse_pairs(data)

    # Empty id keeps the last valid id.
    data = b"id: 7\ndata: a\n\nid:\ndata: b\n\n"
    assert sse.parse_pairs(data) == [("7", "a"), ("7", "b")], sse.parse_pairs(data)

    # id containing NUL is invalid and does not replace the last valid id.
    data = b"id: 7\ndata: a\n\nid: 8\x00x\ndata: b\n\n"
    assert sse.parse_pairs(data) == [("7", "a"), ("7", "b")], sse.parse_pairs(data)

    # CR-only terminators.
    data = b"id: 1\rdata: x\r\r"
    assert sse.parse_pairs(data) == [("1", "x")], sse.parse_pairs(data)

    # One leading space after the colon is stripped; extra spaces are kept.
    data = b"data:  two spaces\n\n"
    assert sse.parse_pairs(data) == [("", " two spaces")], sse.parse_pairs(data)

    # "data" line without a colon has an empty value.
    data = b"data\ndata: y\n\n"
    assert sse.parse_pairs(data) == [("", "\ny")], sse.parse_pairs(data)

    # A line of spaces is not blank: it is an unknown field, no dispatch.
    data = b"data: z\n   \n\n"
    assert sse.parse_pairs(data) == [("", "z")], sse.parse_pairs(data)

    # event: type is exposed but does not affect (id, body) equality.
    ev = sse.parse_bytes(b"id: 2\nevent: tick\ndata: v\n\n")[0]
    assert (ev.id, ev.data, ev.etype) == ("2", "v", "tick"), ev
    assert ev == ("2", "v") and ("2", "v") == ev

    # A blank line with no body dispatches nothing.
    assert sse.parse_pairs(b"\n\r\n\r\r") == []

    # retry is parsed and ignored.
    assert sse.parse_pairs(b"retry: 500\ndata: q\n\n") == [("", "q")]
    return "10 protocol edge cases"


def test_eof_behaviour() -> str:
    """An unterminated trailing event is not dispatched; terminated ones are."""

    parser = sse.SseParser()
    assert [e.as_tuple() for e in parser.feed(b"id: 3\ndata: last")] == []
    # The last body line is still unterminated, so it is buffered as a line.
    assert parser.pending_body == b"" and parser.pending_line == b"data: last"
    # The body line and the blank line arrive later: dispatch then.
    assert [e.as_tuple() for e in parser.feed(b"\n\n")] == [("3", "last")]
    assert parser.pending_body == b""

    # A stream that ends mid-event dispatches nothing at EOF.
    parser = sse.SseParser()
    assert [e.as_tuple() for e in parser.feed(b"id: 4\ndata: cut")] == []
    assert parser.close() == []
    assert parser.pending_body == b""

    # A partial line survives a snapshot/restore untouched.
    parser = sse.SseParser()
    parser.feed(b"id: 4\ndata: par")
    parser = sse.SseParser.restore(parser.snapshot())
    assert [e.as_tuple() for e in parser.feed(b"tial\n\n")] == [("4", "partial")]
    return "trailing partial event held until its blank line"


# ------------------------------------------------------------------- readings


def memory_peak(label: str, fn):
    tracemalloc.start()
    t0 = time.perf_counter()
    detail = fn()
    elapsed = time.perf_counter() - t0
    _, peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    return detail, elapsed, peak


def main() -> int:
    print(f"python {sys.version.split()[0]}  interpreter={sys.executable}")

    tests = [
        ("fixture whole-stream agreement", test_fixture_whole),
        ("arbitrary chunkings", test_chunkings),
        ("CR/LF suspension points", test_crlf_split_boundary),
        ("immediate readability (stream open)", test_immediacy),
        ("resume at every byte offset", test_resume_every_offset),
        ("eight continuous waves + resume", test_eight_waves_continuous),
        ("repeated migration", test_multi_migration),
        ("restore blob validation", test_restore_validation),
        ("protocol edge cases", test_protocol_edges),
        ("EOF behaviour", test_eof_behaviour),
    ]

    timings = []
    for name, fn in tests:
        detail, elapsed, peak = memory_peak(name, fn)
        check(name, lambda d=detail: d)
        timings.append((name, elapsed, peak))

    # Contract readings.
    wave = wave_stream(SEED_BASE)[0]
    print("\n-- contract readings --------------------------------------")
    print(f"seed {SEED_BASE} wave: {len(wave)} bytes, 11 events")
    parser = sse.SseParser()
    peak_blob = 0
    for b in wave:
        for _ in parser.feed(bytes([b])):
            pass
        peak_blob = max(peak_blob, len(parser.snapshot()))
    print(f"largest snapshot on a byte-wise feed: {peak_blob} bytes "
          f"(cap {MAX_STATE_BYTES})")
    assert peak_blob <= MAX_STATE_BYTES

    # Stress: the biggest *incompressible* pending body that still fits the cap.
    # (The blob is compressed when the raw framing would overflow, so a highly
    # repetitive body stretches far beyond the raw budget.)
    import random as _random

    def fits(n: int) -> bool:
        p = sse.SseParser()
        p.feed(b"id: 12345\n")
        rng = _random.Random(7311)
        body = bytes(rng.randrange(33, 127) for _ in range(n))
        p.feed(b"data: " + body + b"\n")
        p.feed(b"data: tail")
        try:
            blob = p.snapshot()
        except sse.StateTooLarge:
            return False
        return len(blob) <= MAX_STATE_BYTES

    lo, hi = 0, 4096
    while lo < hi:
        mid = (lo + hi + 1) // 2
        lo, hi = (mid, hi) if fits(mid) else (lo, mid - 1)
    print(f"largest incompressible serialisable pending body: {lo} bytes")

    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    # ru_maxrss is bytes on Darwin and KiB on Linux.
    rss_kib = rss / 1024 if sys.platform == "darwin" else rss
    print(f"peak RSS after tests: {rss_kib / 1024:.1f} MiB")
    print("\n-- timings ------------------------------------------------")
    for name, elapsed, peak in timings:
        print(f"{elapsed:7.3f}s  tracemalloc peak {peak / 1024:8.1f} KiB  {name}")

    failed = [r for r in _results if not r[1]]
    print(f"\n{len(_results) - len(failed)}/{len(_results)} checks passed")
    if failed:
        for name, _, detail in failed:
            print(f"  FAILED {name}: {detail}")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
