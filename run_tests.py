"""Local test entry point for AI-021 (Base64 clips split mid-group).

Run with the task interpreter::

    /Users/.../runtime/bin/python -I run_tests.py

Checks performed
----------------
1. Sample agreement: the first 48 wire bytes and the first event match the
   task's published sample; 13 events in total.
2. Arbitrary-chunk invariance: whole stream, per-byte, random chunkings
   (fixed and varied seeds), chunk boundaries forced *inside* Base64 groups,
   and chunk boundaries immediately after ``</clip>`` all produce identical
   event sequences.
3. Streaming latency ("independent deadline"): after every prefix of the wire
   the parser has emitted exactly the matured events, no more, no less.
4. Interruption recovery: for a byte offset, serialize state (<= 256 bytes),
   build a fresh parser from it, feed only the remaining bytes; compare events
   with the uninterrupted run (no re-emission of already-published events).
   Also tested across "waves": multiple fixture seeds concatenated inside one
   shared root, resuming at arbitrary offsets.
5. Bounded state: snapshot size never exceeds 256 bytes, including mid-entry,
   mid-tag and mid-base64-group, for long (multi-KB) payloads.

Everything uses only the Python 3.11 standard library.
"""

from __future__ import annotations

import base64
import binascii
import os
import random
import sys

# Under ``python -I`` neither the script directory nor the CWD is importable,
# so expose this workspace explicitly (fixture.py ships with the task).
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import fixture
from stream_parser import MAX_SNAPSHOT_BYTES, ClipStreamParser, parse_chunks


FAILURES: list[str] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    status = "PASS" if ok else "FAIL"
    line = f"[{status}] {name}"
    if detail:
        line += f"  ({detail})"
    print(line)
    if not ok:
        FAILURES.append(name)


# --------------------------------------------------------------------- setup
def build_stream(seeds=(13,)) -> tuple[bytes, list[list]]:
    """Eight waves sharing one outermost XML root.

    Per the acceptance spec each wave is spliced in as its child elements: the
    first wave contributes ``<audio>``, later waves drop their own ``<audio>``
    opener, and a single ``</audio>`` closes the combined stream.
    """
    all_parts: list[bytes] = []
    expected: list[list] = []
    for wave, seed in enumerate(seeds):
        parts = fixture.fixture(seed)
        for index, (raw, events) in enumerate(parts):
            if index == 0 and wave > 0:
                continue  # drop per-wave <audio>
            if index == len(parts) - 1 and wave < len(seeds) - 1:
                continue  # drop per-wave </audio>
            all_parts.append(raw)
            expected.extend(events)
    return b"".join(all_parts), expected


def wire(sample_seed=13) -> tuple[bytes, list[list]]:
    return build_stream((sample_seed,))


# -------------------------------------------------------------------- checks
def test_sample() -> None:
    data, expected = wire(13)
    head = data[:48].hex()
    sample_head = (
        "3c617564696f3e3c636c69702069643d2230223e6532464f516f6f5962200a"
        "30704d45573276535a2f583641332b4836"
    )
    check("sample: first 48 bytes", head == sample_head, head)
    check("sample: total events = 13", len(expected) == 13, f"{len(expected)}")

    # The first published event must match the sample's [id, nbytes, crc].
    got = parse_chunks([data])
    check("sample: first event", got[0] == ["0", 33, 4276638519], repr(got[0]))
    check("sample: full event list", got == expected, _diff(got, expected))


def test_fixture_segments() -> None:
    """Each fixture segment must publish exactly the events it declares.

    The fixture annotates every wire byte-range with the event list that must be
    ready once those bytes have arrived (``(线上字节, 新增事件列表)``).  Feeding
    one segment at a time must yield exactly the union, in order.
    """
    parts = fixture.fixture(13)
    parser = ClipStreamParser()
    published: list[list] = []
    ok = True
    detail = ""
    cursor = 0
    for index, (raw, declared) in enumerate(parts):
        got = parser.feed(raw)
        if got != declared:
            ok = False
            detail = f"segment {index} at byte {cursor}: got {got!r} declared {declared!r}"
            break
        published.extend(got)
        cursor += len(raw)
    check("fixture: events mature at the exact declared segment", ok, detail)
    check("fixture: published list equals fixture events",
          published == [ev for _, evs in (parts) for ev in evs],
          _diff(published, [ev for _, evs in parts for ev in evs]))


def _diff(got, expected) -> str:
    if got == expected:
        return ""
    for idx, (a, b) in enumerate(zip(got, expected)):
        if a != b:
            return f"index {idx}: got {a!r} expected {b!r}"
    return f"length {len(got)} vs {len(expected)}"


def test_chunk_invariance() -> None:
    data, expected = wire(13)

    check("chunks: single blob", parse_chunks([data]) == expected)
    check("chunks: per byte", parse_chunks([data[i:i+1] for i in range(len(data))]) == expected)

    rng = random.Random(7)
    ok = True
    for trial in range(200):
        cut = sorted(rng.sample(range(1, len(data)), rng.randrange(0, 40)))
        pieces = _split(data, cut)
        if parse_chunks(pieces) != expected:
            ok = False
            break
    check("chunks: 200 random chunkings", ok)

    # Boundaries forced every 4-char base64 group offset — i.e. every possible
    # position inside a quartet's window.
    forced = [data[i:i+3] for i in range(0, len(data), 3)]
    check("chunks: stride-3 slicing", parse_chunks(forced) == expected)

    forced2 = [data[i:i+5] for i in range(0, len(data), 5)]
    check("chunks: stride-5 slicing", parse_chunks(forced2) == expected)

    # Chunk boundary exactly after every </clip> end marker.
    close_positions = [i for i in range(len(data)) if data.startswith(b"</clip>", i)]
    cuts = [p + len(b"</clip>") for p in close_positions]
    check("chunks: split after each </clip>", parse_chunks(_split(data, cuts)) == expected)

    # Chunk boundary in the middle of each end tag.
    cuts = [p + 3 for p in close_positions]
    check("chunks: split inside </clip>", parse_chunks(_split(data, cuts)) == expected)

    # Two empty chunk injections must be harmless.
    check("chunks: empty chunk tolerance", parse_chunks([b""] + _split(data, [len(data)//2]) + [b""]) == expected)


def _split(data: bytes, cuts: list[int]) -> list[bytes]:
    cuts = sorted(set(c for c in cuts if 0 < c < len(data)))
    out, prev = [], 0
    for c in cuts:
        out.append(data[prev:c])
        prev = c
    out.append(data[prev:])
    return out


def test_latency() -> None:
    """After each prefix, exactly the matured events are visible."""
    data, expected = wire(13)
    parser = ClipStreamParser()
    published: list[list] = []
    expected_index = 0
    ok = True
    detail = ""

    # Map: the event matures exactly when the closing '>' of </clip> arrives.
    close_ends = [i + len(b"</clip>") for i in range(len(data)) if data.startswith(b"</clip>", i)]

    for pos in range(len(data) + 1):
        # Feed one byte at a time; record after each byte.
        if pos < len(data):
            events = parser.feed(data[pos:pos+1])
            published.extend(events)
        # After this iteration exactly pos+1 wire bytes have been consumed.
        consumed = pos + 1 if pos < len(data) else len(data)
        due = sum(1 for e in close_ends if e <= consumed)
        if len(published) != due:
            ok = False
            detail = f"after {consumed} bytes: published {len(published)} due {due}"
            break
    check("latency: per-byte maturity, no early/no late events", ok, detail)

    check("latency: values match", published == expected, _diff(published, expected))

    # Upstream stall: feed a full prefix and read events without closing input.
    full_prefix = data[:close_ends[-1]]  # everything up to and incl. last </clip>
    parser2 = ClipStreamParser()
    got = parser2.feed(full_prefix)
    check(
        "latency: stalled upstream, all matured events readable",
        got == expected,
        _diff(got, expected),
    )

    # Conversely, an open (unterminated) entry must stay invisible even when
    # every byte up to but not including its '>' has arrived.
    partial = data[:close_ends[0] - 1]
    check("latency: pre-'>' entry invisible", parse_chunks([partial]) == [])


def test_recovery_per_offset() -> None:
    """Snapshot at every byte offset; resume reproduces identical events."""
    data, expected = wire(13)

    # Precompute per-offset event counts from a reference run.
    ref = ClipStreamParser()
    counts = [0]
    for b in data:
        counts.append(counts[-1] + len(ref.feed(bytes([b]))))
    ref_events = parse_chunks([data])

    max_snapshot = 0
    ok = True
    detail = ""
    for offset in range(len(data) + 1):
        p1 = ClipStreamParser()
        got1 = p1.feed(data[:offset])
        snap = p1.snapshot()
        max_snapshot = max(max_snapshot, len(snap))
        if len(snap) > MAX_SNAPSHOT_BYTES:
            ok = False
            detail = f"offset {offset}: snapshot {len(snap)} bytes"
            break
        p2 = ClipStreamParser.from_snapshot(snap)
        got2 = p2.feed(data[offset:])
        combined = got1 + got2
        if combined != expected:
            ok = False
            detail = f"offset {offset}: " + _diff(combined, expected)
            break
        if len(got1) != counts[offset]:
            ok = False
            detail = f"offset {offset}: premature/late publish {len(got1)} vs {counts[offset]}"
            break
    check("recovery: resume at every byte offset", ok, detail)
    check("recovery: snapshot <= 256 bytes at every offset", max_snapshot <= MAX_SNAPSHOT_BYTES,
          f"max {max_snapshot}")


def test_recovery_random_offsets() -> None:
    """Random offsets, including inside tags and inside base64 groups."""
    data, expected = wire(13)
    rng = random.Random(99)
    ok = True
    detail = ""
    for _ in range(300):
        offset = rng.randrange(0, len(data) + 1)
        p1 = ClipStreamParser()
        got1 = p1.feed(data[:offset])
        p2 = ClipStreamParser.from_snapshot(p1.snapshot())
        got2 = p2.feed(data[offset:])
        if got1 + got2 != expected:
            ok = False
            detail = f"offset {offset}"
            break
    check("recovery: 300 random offsets", ok, detail)


def test_recovery_waves() -> None:
    """Eight waves under one shared root; resume mid-flight across them."""
    seeds = (13, 21, 34, 55, 89, 144, 233, 377)
    data, expected = build_stream(seeds)
    check("waves: 8 seeds, event count", len(expected) == 13 * len(seeds),
          f"{len(expected)}")

    rng = random.Random(1234)
    ok = True
    detail = ""
    max_snapshot = 0
    for _ in range(120):
        offset = rng.randrange(0, len(data) + 1)
        p1 = ClipStreamParser()
        got1 = p1.feed(data[:offset])
        snap = p1.snapshot()
        max_snapshot = max(max_snapshot, len(snap))
        p2 = ClipStreamParser.from_snapshot(snap)
        got2 = p2.feed(data[offset:])
        if got1 + got2 != expected:
            ok = False
            detail = f"offset {offset}: " + _diff(got1 + got2, expected)
            break
        # Downstream keeps got1; the resumed instance must not re-send it.
        if any(e in got1 for e in got2):
            ok = False
            detail = f"offset {offset}: duplicated event after resume"
            break
    check("waves: resume at random offsets across 8 waves", ok, detail)
    check("waves: snapshot <= 256 bytes", max_snapshot <= MAX_SNAPSHOT_BYTES,
          f"max {max_snapshot}")


def test_long_entries_bounded_state() -> None:
    """Long payloads must not grow the recovery state beyond 256 bytes."""
    # Build a stream with a very large base64 payload containing whitespace.
    payload = bytes(range(256)) * 40          # 10 240 bytes of audio
    b64 = base64.b64encode(payload)
    spaced = b" ".join(b64[i:i+9] for i in range(0, len(b64), 9)) + b"\n"
    wire_bytes = (
        b"<audio><clip id=\"long\">" + spaced + b"</clip></audio>"
    )
    expected = [["long", len(payload), binascii.crc32(payload) & 0xFFFFFFFF]]
    got = parse_chunks([wire_bytes])
    check("long: decode correctness", got == expected, _diff(got, expected))

    # Feed in tiny random chunks, snapshot after each, verify <= 256 bytes and
    # that resuming at random points reproduces the event.
    rng = random.Random(5)
    cuts = sorted(rng.sample(range(1, len(wire_bytes)), 60))
    pieces = _split(wire_bytes, cuts)
    parser = ClipStreamParser()
    max_snapshot = 0
    for i, piece in enumerate(pieces):
        parser.feed(piece)
        max_snapshot = max(max_snapshot, len(parser.snapshot()))

    ok = True
    for offset in cuts:
        p1 = ClipStreamParser()
        got1 = p1.feed(wire_bytes[:offset])
        p2 = ClipStreamParser.from_snapshot(p1.snapshot())
        got2 = p2.feed(wire_bytes[offset:])
        if got1 + got2 != expected:
            ok = False
            break
    check("long: snapshot <= 256 bytes after every chunk", max_snapshot <= MAX_SNAPSHOT_BYTES,
          f"max {max_snapshot} over {len(wire_bytes)} wire bytes")
    check("long: resume reproduces checksum everywhere", ok)

    # No premature publication: an unterminated long clip must stay invisible.
    prefix = wire_bytes[: wire_bytes.index(b"</clip>")]
    check("long: unterminated clip invisible", parse_chunks([prefix]) == [])


def test_whitespace_variants() -> None:
    """Any XML whitespace may be injected, including at quartet boundaries."""
    raw = b"hello world" * 3
    b64 = base64.b64encode(raw)
    variants = [
        b"<audio><clip id='7'>" + b64 + b"</clip></audio>",
        b'<audio><clip id="7">' + b64 + b"</clip></audio>",
        b'<audio><clip id="7">' + b"\r\n".join(b64[i:i+4] for i in range(0, len(b64), 4)) + b"\n\t</clip></audio>",
        b'<audio><clip id="7"> ' + b64[:2] + b" \n\t " + b64[2:] + b"</clip></audio>",
    ]
    expected = [["7", len(raw), binascii.crc32(raw) & 0xFFFFFFFF]]
    ok = True
    detail = ""
    for i, v in enumerate(variants):
        got = parse_chunks([v])
        if got != expected:
            ok = False
            detail = f"variant {i}: {got!r}"
            break
    check("whitespace: entity-free variants", ok, detail)

    # Mid-quartet chunk splits with injected whitespace.
    piece_v = variants[2]
    cuts = list(range(1, len(piece_v)))
    ok = all(parse_chunks(_split(piece_v, [c])) == expected for c in cuts)
    check("whitespace: split at every byte of whitespaced stream", ok)


def test_id_from_outer_marker() -> None:
    """IDs come from the outer start marker; special chars survive."""
    for cid in ["0", "42", "abc-9", "λ"]:
        raw = b"\x00\x01\x02"
        b64 = base64.b64encode(raw)
        stream = f'<audio><clip id="{cid}">'.encode() + b64 + b"</clip></audio>"
        got = parse_chunks([stream])
        check(f"id: {cid!r}", got == [[cid, 3, binascii.crc32(raw) & 0xFFFFFFFF]], repr(got))

    # XML entities in the id attribute decode to the same id.
    raw = b"\x01\x02\x03"
    b64 = base64.b64encode(raw)
    stream = b'<audio><clip id="a&amp;b&#65;">' + b64 + b"</clip></audio>"
    got = parse_chunks([stream])
    check("id: entity-escaped attribute", got == [["a&bA", 3, binascii.crc32(raw) & 0xFFFFFFFF]], repr(got))

    # Whether the id marker itself is split across chunks.
    stream = b'<audio><clip id="s">' + b64 + b"</clip></audio>"
    cut = stream.index(b'id="') + 4
    check("id: start tag split across chunks", parse_chunks(_split(stream, [cut])) ==
          [["s", 3, binascii.crc32(raw) & 0xFFFFFFFF]])

    # Self-closing empty entry publishes 0 bytes / crc 0.
    check("id: self-closing empty clip", parse_chunks([b'<audio><clip id="e"/></audio>']) == [["e", 0, 0]])


def test_resource_readings() -> None:
    """Report measured runtime/resource figures (informational + hard bounds)."""
    import time
    import tracemalloc

    data, expected = wire(13)
    # Worst-case granularity: one byte at a time.
    tracemalloc.start()
    t0 = time.perf_counter()
    parser = ClipStreamParser()
    events = []
    peak_snap = 0
    for i in range(len(data)):
        events.extend(parser.feed(data[i:i+1]))
        peak_snap = max(peak_snap, len(parser.snapshot()))
    elapsed = time.perf_counter() - t0
    _, peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()

    check("resources: per-byte parse matches reference", events == expected)
    print(f"       wire bytes={len(data)} per-byte elapsed={elapsed*1e3:.2f} ms "
          f"peak python memory={peak} B max snapshot={peak_snap} B")

    # Large stream throughput for the long-entry scenario.
    raw = bytes(range(256)) * 40
    b64 = base64.b64encode(raw)
    big = b'<audio><clip id="x">' + b" ".join(b64[i:i+9] for i in range(0, len(b64), 9)) + b"</clip></audio>"
    t0 = time.perf_counter()
    parser = ClipStreamParser()
    out = parser.feed(big)
    elapsed = time.perf_counter() - t0
    check("resources: 15KB entry decodes", out == [["x", len(raw), binascii.crc32(raw) & 0xFFFFFFFF]],
          f"{len(big)} wire bytes in {elapsed*1e3:.2f} ms, snapshot {len(parser.snapshot())} B")


# ------------------------------------------------------------- snapshot format
def test_snapshot_budget_adversarial() -> None:
    """Maximize every variable part of the snapshot; it must stay <= 256 B."""
    from stream_parser import MAX_ID_JSON_BYTES, MAX_TAG_BYTES

    max_seen = 0
    detail = []

    # (a) Longest partial *opening* tag the budget admits, while outside an
    #     entry.  One byte more must be refused, not silently uncheckpointable.
    _prefix = b'<audio><clip id="9" x="'
    _tag_so_far = _prefix[_prefix.index(b"<clip"):]
    _pad = MAX_TAG_BYTES - len(_tag_so_far)
    p = ClipStreamParser()
    p.feed(_prefix + b"z" * _pad)
    snap = p.snapshot()
    max_seen = max(max_seen, len(snap))
    check("budget: longest opening tag still checkpoints", len(snap) <= MAX_SNAPSHOT_BYTES,
          f"{len(p._tag)}B tag -> {len(snap)}B snapshot")

    refused = False
    try:
        ClipStreamParser().feed(_prefix + b"z" * (_pad + 1))
    except ValueError:
        refused = True
    check("budget: over-budget opening tag is refused", refused)

    # (b) Worst id: 48 JSON-escaped bytes worth of code points that double in
    #     UTF-8 and expand to \uXXXX, together with a partial end tag and three
    #     pending base64 characters.
    wide_id = "é" * (MAX_ID_JSON_BYTES // 6)   # \uXXXX = 6 JSON bytes each
    stream = f'<audio><clip id="{wide_id}">'.encode() + b"QUJD" + b"</clic"
    p = ClipStreamParser()
    p.feed(stream)
    max_seen = max(max_seen, len(p.snapshot()))
    check("budget: widest id mid-end-tag", len(p.snapshot()) <= MAX_SNAPSHOT_BYTES,
          f"id JSON {_json_len(wide_id)}B, snapshot {len(p.snapshot())}B")

    # Same id checkpointed exactly at opening-tag completion (no end tag yet).
    p = ClipStreamParser()
    p.feed(f'<audio><clip id="{wide_id}">'.encode())
    max_seen = max(max_seen, len(p.snapshot()))

    # (c) Three pending Base64 chars + the widest id + huge counters from a very
    #     long payload, checkpointed mid-way through the end tag.
    payload = bytes(range(256)) * 40
    b64 = base64.b64encode(payload)
    wire_bytes = (f'<audio><clip id="{wide_id}">'.encode() + b64 + b"</cli")
    p = ClipStreamParser()
    p.feed(wire_bytes)
    max_seen = max(max_seen, len(p.snapshot()))
    check("budget: long payload mid-end-tag", len(p.snapshot()) <= MAX_SNAPSHOT_BYTES,
          f"n={p._nbytes} crc={p._crc} snapshot {len(p.snapshot())}B")

    # (d) Three pending base64 chars and no end tag yet.
    p = ClipStreamParser()
    p.feed(f'<audio><clip id="{wide_id}">'.encode() + b"Q" * 3)
    max_seen = max(max_seen, len(p.snapshot()))

    check("budget: all adversarial snapshots <= 256 B", max_seen <= MAX_SNAPSHOT_BYTES,
          f"max {max_seen}B " + "; ".join(detail))

    # Every one of those states must round-trip through from_snapshot exactly.
    ok = True
    for stream_bytes in (
        _prefix + b"z" * _pad,
        stream,
        wire_bytes,
    ):
        p1 = ClipStreamParser()
        p1.feed(stream_bytes)
        p2 = ClipStreamParser.from_snapshot(p1.snapshot())
        p3 = ClipStreamParser.from_snapshot(p2.snapshot())
        if p3.snapshot() != p2.snapshot() or p2.snapshot() != p1.snapshot():
            ok = False
            break
    check("budget: adversarial snapshots re-serialize identically", ok)


def _json_len(text: str) -> int:
    import json
    return len(json.dumps(text, ensure_ascii=True)) - 2


def test_snapshot_roundtrip_identity() -> None:
    """Snapshot/restore must not perturb subsequent behaviour."""
    data, expected = wire(13)
    p1 = ClipStreamParser()
    p1.feed(data[:100])
    snap_a = p1.snapshot()
    p2 = ClipStreamParser.from_snapshot(snap_a)
    check("snapshot: deterministic size", len(p2.snapshot()) <= MAX_SNAPSHOT_BYTES,
          f"{len(p2.snapshot())} bytes mid-entry")
    check("snapshot: restore->snapshot->restore works",
          p2.feed(data[100:]) == expected[len(parse_chunks([data[:100]])):])


def main() -> int:
    print(f"python {sys.version.split()[0]}")
    tests = [
        test_sample,
        test_fixture_segments,
        test_chunk_invariance,
        test_latency,
        test_recovery_per_offset,
        test_recovery_random_offsets,
        test_recovery_waves,
        test_long_entries_bounded_state,
        test_whitespace_variants,
        test_id_from_outer_marker,
        test_snapshot_roundtrip_identity,
        test_snapshot_budget_adversarial,
        test_resource_readings,
    ]
    for t in tests:
        t()
    print()
    if FAILURES:
        print(f"FAILED: {len(FAILURES)} check(s)")
        for f in FAILURES:
            print(f"  - {f}")
        return 1
    print("ALL CHECKS PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
