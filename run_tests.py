#!/usr/bin/env python3
"""Local test entry point for AI-020 (RS-framed incremental JSON reader).

Run with the task interpreter:

    /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python run_tests.py

The tests exercise the four public acceptance conditions:

* events: the fixture(seed) event stream, matched item by item under
  byte-by-byte, random and merged chunkings (I/O splits are free);
* independent deadline: while the input stays open and the producer stalls,
  every event matured by the bytes already delivered is readable, with no
  missing and no extra events;
* interruption recovery: eight complete logical waves with increasing seed and
  a continuously counted index; migration at arbitrary byte offsets with a
  resumable payload of at most 256 bytes that alone lets a fresh instance
  continue without replaying published events;
* abort numbering: starts at 0, an abort marks the position of the next item
  that has not been published, and only publishing an item advances it.
"""

import json
import os
import random
import sys
import traceback

# Works even under ``python -I``: the reader and fixture live next to this file.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import fixture
import rsjson

WAVE_SEEDS = list(range(13, 21))     # eight complete logical waves
FIRST_SEED = WAVE_SEEDS[0]
ITEMS_PER_WAVE = 14
SAMPLE_HEX = (
    "1e7b0a20226e6f223a20302c0a2022747874223a2022e8939d5c6ee5858934323433220a7d0a"
    "1e7b2268616c66223a1e"
)
SAMPLE_FIRST_EVENT = ("item", {"no": 0, "txt": "蓝\n光4243"})
SAMPLE_TOTAL_EVENTS = 18

_failures = []
_checks = [0]


def reference_events(stream, start_index=0):
    """Independent whole-stream reference for the framing rules.

    Split on RS: each piece is one record's text.  A record is published when
    the piece holds a complete JSON value (found with ``raw_decode``),
    optionally padded with horizontal whitespace, and then a newline.  Bytes
    past that newline are outside any record.  A piece that never reaches
    that shape is aborted if a later RS displaces it; the final piece has no
    successor, so it simply waits.
    """
    out = []
    index = start_index
    decoder = json.JSONDecoder()
    pieces = stream.split(b"\x1e")[1:]
    for pos, piece in enumerate(pieces):
        final = pos == len(pieces) - 1
        published = False
        try:
            text = piece.decode("utf-8")
        except UnicodeDecodeError:
            text = ""
        if text:
            start = len(text) - len(text.lstrip(" \t\r\n"))
            try:
                value, end = decoder.raw_decode(text, start)
            except ValueError:
                pass
            else:
                tail = text[end:]
                if tail.lstrip(" \t\r").startswith("\n"):
                    out.append(("item", value))
                    index += 1
                    published = True
        if not published and not final and piece.strip(b" \t\r\n"):
            out.append(("aborted", index))
    return out


def check(condition, label, detail=""):
    _checks[0] += 1
    if not condition:
        _failures.append(f"{label}: {detail}" if detail else label)


def _as_lists(value):
    """Event spelling is compared as JSON-like lists; tuple/list is not a diff."""
    if isinstance(value, (list, tuple)):
        return [_as_lists(item) for item in value]
    if isinstance(value, dict):
        return {key: _as_lists(item) for key, item in value.items()}
    return value


def check_eq(got, want, label):
    """Compare event kind, value and order item by item."""
    _checks[0] += 1
    if _as_lists(got) != _as_lists(want):
        _failures.append(f"{label}\n  got : {got!r}\n  want: {want!r}")


# ---------------------------------------------------------------------------
# Expected data derived from the fixture
# ---------------------------------------------------------------------------

def wave_expected(seed, base_index=0):
    """Return (parts, [(offset_exclusive, [events]), ...], events)."""
    parts = fixture.fixture(seed)
    expected = []
    offset = 0
    events = []
    for raw, evs in parts:
        offset += len(raw)
        mapped = []
        for ev in evs:
            kind = ev[0]
            if kind == "aborted":
                mapped.append(("aborted", base_index + ev[1]))
            elif kind == "item":
                mapped.append(("item", ev[1]))
            else:
                mapped.append(tuple(ev))
        expected.append((offset, len(raw), mapped))
        events.extend(mapped)
    return parts, expected, events


def build_waves(seeds=WAVE_SEEDS):
    stream = bytearray()
    timeline = []     # (offset_exclusive, events_mature_at_that_offset)
    events = []
    for wave, seed in enumerate(seeds):
        base_index = wave * ITEMS_PER_WAVE
        parts, _expected, _wave_events = wave_expected(seed, base_index)
        base = len(stream)
        local = 0
        for raw, evs in parts:
            local += len(raw)
            absolute = base + local
            mapped = []
            for ev in evs:
                if ev[0] == "aborted":
                    mapped.append(("aborted", base_index + ev[1]))
                else:
                    mapped.append(("item", ev[1]))
            timeline.append((absolute, mapped))
            events.extend(mapped)
            stream.extend(raw)
    return bytes(stream), timeline, events


def expected_at(timeline, position):
    out = []
    for offset, evs in timeline:
        if offset <= position:
            out.extend(evs)
        else:
            break
    return out


# ---------------------------------------------------------------------------
# Tests
# ---------------------------------------------------------------------------

def test_sample_contract():
    raw = bytes.fromhex(SAMPLE_HEX)
    stream, timeline, events = build_waves([FIRST_SEED])
    check(len(raw) <= 48, "sample stream head is at most 48 bytes", str(len(raw)))
    check(stream.startswith(raw), "sample head is a stream prefix")
    check_eq(len(events), SAMPLE_TOTAL_EVENTS, "sample total event count")

    got = rsjson.iter_events([raw])
    check_eq(got, [SAMPLE_FIRST_EVENT, ("aborted", 1)], "sample head events")
    check_eq(
        [tuple(ev) for ev in fixture.fixture(FIRST_SEED)[1][1]],
        [SAMPLE_FIRST_EVENT],
        "fixture first item event",
    )


def test_fixture_event_order():
    for seed in WAVE_SEEDS:
        parts = fixture.fixture(seed)
        _p, expected, events = wave_expected(seed)
        got = rsjson.iter_events([raw for raw, _ in parts])
        check_eq(got, events, f"fixture seed {seed} event sequence")


def test_chunkings():
    stream, timeline, events = build_waves()
    rng = random.Random(20261211)
    plans = {
        "single blob": [len(stream)],
        "byte by byte": [1] * len(stream),
        "random 1..7": None,
        "random 1..97": None,
        "one chunk per fixture part": None,
    }
    plans["random 1..7"] = [rng.randint(1, 7) for _ in range(len(stream))]
    plans["random 1..97"] = [rng.randint(1, 97) for _ in range(len(stream))]
    part_sizes = [len(raw) for seed in WAVE_SEEDS for raw, _ in fixture.fixture(seed)]
    plans["one chunk per fixture part"] = part_sizes

    for name, sizes in plans.items():
        chunks = []
        pos = 0
        for size in sizes:
            if pos >= len(stream):
                break
            chunks.append(stream[pos:pos + size])
            pos += size
        if pos < len(stream):
            chunks.append(stream[pos:])
        got = rsjson.iter_events(chunks)
        check_eq(got, events, f"chunking [{name}]")


def test_adversarial_streams_against_reference():
    """Hand-built streams must agree with an independent whole-stream model."""
    rng = random.Random(99)
    atoms = [
        b"\x1e",
        b'{"no": 0, "txt": "\xe8\x93\x9d\\n"\n}\n',
        b'{"no": 1}\n',
        b'{"half":',
        b'{"no": 2, "s": "a}b\\"c"\n}\n',
        b"  \n",
        b"[]\n",
        b'{"n": [1, 2, {"k": "v"}]}\n',
        b'{"broken": }\n',
        b'\x1e{"no": 3}\n\x1e',
        b"\n",
        b"junk",
    ]
    cases = [b"".join(rng.choice(atoms) for _ in range(rng.randint(1, 12))) for _ in range(400)]
    cases += [
        b"",
        b"\x1e",
        b"\x1e\x1e",
        b'\x1e{"a": 1}\n',
        b'\x1e{"a": 1}\n\x1e',
        b'\x1e{"a": 1}\n\x1e{"b": 2}\n',
        b'\x1e{"a": 1}\x1e{"b": 2}\n',
        b'\x1e{"a": 1}\n\x1e{"half":\x1e{"c": 3}\n',
        b'\x1e{"s": "\x1e"}\n',
    ]
    for stream in cases:
        want = reference_events(stream)
        got = rsjson.iter_events([stream])
        check_eq(got, want, f"reference mismatch for {stream!r}")
        # The same stream must also survive arbitrary chunking and one-hop resume.
        chunks = []
        pos = 0
        while pos < len(stream):
            size = rng.randint(1, 5)
            chunks.append(stream[pos:pos + size])
            pos += size
        check_eq(rsjson.iter_events(chunks), want, f"chunked mismatch for {stream!r}")
        cut = rng.randrange(len(stream) + 1)
        reader = rsjson.RecordStream()
        published = reader.feed(stream[:cut])
        resumed = rsjson.RecordStream.from_resume(reader.resume_blob())
        check_eq(published + resumed.feed(stream[cut:]), want, f"resume mismatch for {stream!r}")


def test_liveness_every_prefix():
    """Every delivered byte count exposes exactly the mature events."""
    stream, timeline, events = build_waves()
    reader = rsjson.RecordStream()
    seen = []
    bad = 0
    for pos, byte in enumerate(stream, 1):
        seen.extend(reader.feed(bytes([byte])))
        want = expected_at(timeline, pos)
        if _as_lists(seen) != _as_lists(want):
            bad += 1
            if bad == 1:
                _failures.append(
                    "liveness prefix %d\n  got : %r\n  want: %r"
                    % (pos, seen[-3:], want[-3:])
                )
            break
    check(bad == 0, "liveness holds at every byte prefix", f"{bad} mismatches")
    check_eq(seen, events, "liveness final event list")


def test_maturity_boundaries():
    """Events mature exactly at the closing positions, never earlier."""
    for seed in WAVE_SEEDS:
        parts = fixture.fixture(seed)
        reader = rsjson.RecordStream()
        pos = 0
        seen = []
        for raw, evs in parts:
            if evs:
                # Feed all but the final byte; nothing may mature yet.
                head, tail = raw[:-1], raw[-1:]
                if head:
                    extra = reader.feed(head)
                    check_eq(extra, [], f"seed {seed} premature event before last byte")
                    seen.extend(extra)
                seen.extend(reader.feed(tail))
            else:
                seen.extend(reader.feed(raw))
            pos += len(raw)
        check_eq(seen, wave_expected(seed)[2], f"seed {seed} maturity timeline")


def test_indentation_does_not_settle():
    reader = rsjson.RecordStream()
    check_eq(reader.feed(b'\x1e{\n "no": 0,\n "txt": "x"\n}'), [], "no newline yet")
    check(reader.pending(), "reader still pending before record newline")
    check_eq(reader.feed(b'\n'), [("item", {"no": 0, "txt": "x"})], "publish on newline")

    reader = rsjson.RecordStream()
    check_eq(reader.feed(b'\x1e{"s": "a\\n}b"}'), [], "escaped newline and brace")
    check_eq(reader.feed(b'\n'), [("item", {"s": "a\n}b"})], "escaped content survives")

    # A newline inside the text is not a record terminator.
    reader = rsjson.RecordStream()
    check_eq(reader.feed(b'\x1e{\n "a": 1\n'), [], "inner newline does not settle")
    check(reader.pending(), "still inside record")
    check_eq(reader.feed(b'}\n'), [("item", {"a": 1})], "record newline publishes")


def test_abort_semantics():
    stream, timeline, events = build_waves([FIRST_SEED])
    aborts = [ev for ev in events if ev[0] == "aborted"]
    check_eq([ev[1] for ev in aborts], [1, 5, 9, 13], "abort numbering from 0")
    items = [ev for ev in events if ev[0] == "item"]
    check_eq([ev[1]["no"] for ev in items], list(range(14)), "only items advance")

    # An abort is followed by the next complete object, still readable.
    reader = rsjson.RecordStream()
    got = reader.feed(b'\x1e{"half":\x1e{"no": 1}\n')
    check_eq(got, [("aborted", 0), ("item", {"no": 1})], "abort then next object")
    check_eq(reader.index, 1, "abort did not advance the index")


def test_resume_every_offset():
    stream, timeline, events = build_waves([FIRST_SEED])
    worst = 0
    for cut in range(len(stream) + 1):
        old = rsjson.RecordStream()
        published = old.feed(stream[:cut])
        blob = old.resume_blob()
        worst = max(worst, len(blob))
        check(len(blob) <= rsjson.RESUME_LIMIT, "resume blob within 256 bytes", str(len(blob)))
        new = rsjson.RecordStream.from_resume(blob)
        rest = new.feed(stream[cut:])
        check_eq(published + rest, events, f"resume at byte {cut}")
    check(worst <= 256, "worst-case resume blob", str(worst))


def test_resume_eight_waves_random_cuts():
    stream, timeline, events = build_waves()
    rng = random.Random(7)
    for _ in range(300):
        cut = rng.randrange(len(stream) + 1)
        old = rsjson.RecordStream()
        published = old.feed(stream[:cut])
        blob = old.resume_blob()
        check(len(blob) <= 256, "wave resume blob within 256 bytes", str(len(blob)))
        new = rsjson.RecordStream.from_resume(blob)
        rest = new.feed(stream[cut:])
        check_eq(published + rest, events, f"8-wave resume at byte {cut}")


def test_resume_multiple_hops():
    """Chained migrations: 8 waves, resumed after every wave boundary."""
    stream, timeline, events = build_waves()
    cuts = [len(b"".join(raw for raw, _ in fixture.fixture(s))) for s in WAVE_SEEDS]
    cuts = [sum(cuts[: i + 1]) for i in range(len(cuts))]
    reader = rsjson.RecordStream()
    seen = []
    pos = 0
    for cut in cuts:
        seen.extend(reader.feed(stream[pos:cut]))
        blob = reader.resume_blob()
        check(len(blob) <= 256, "hop blob within 256 bytes", str(len(blob)))
        reader = rsjson.RecordStream.from_resume(blob)
        pos = cut
    seen.extend(reader.feed(stream[pos:]))
    check_eq(seen, events, "chained hops preserve order")


def test_no_replay_after_resume():
    stream, _timeline, events = build_waves([FIRST_SEED])
    cut = 120
    old = rsjson.RecordStream()
    published = old.feed(stream[:cut])
    new = rsjson.RecordStream.from_resume(old.resume_blob())
    rest = new.feed(stream[cut:])
    check_eq(rest, events[len(published):], "published events are not replayed")
    check_eq(published + rest, events, "no event lost at the cut")


def test_pending_and_stall():
    reader = rsjson.RecordStream()
    check_eq(reader.feed(b'\x1e{"a":'), [], "nothing mature mid-object")
    check(reader.pending(), "pending while upstream stalls")
    check_eq(reader.feed(b"1"), [], "still nothing mature")
    check_eq(reader.feed(b"}\n"), [("item", {"a": 1})], "matures at newline")
    check(not reader.pending(), "idle after publishing")
    check_eq(reader.feed(b""), [], "empty chunk is harmless")


def test_large_open_record_resume():
    """An open record bigger than 256 bytes must still resume losslessly."""
    big = {"no": 0, "blob": "a" * 4000}
    body = json.dumps(big, indent=1).encode()
    stream = b"\x1e" + body  # record still open: no terminating newline yet
    reader = rsjson.RecordStream()
    check_eq(reader.feed(stream), [], "large open record publishes nothing")
    blob = reader.resume_blob()
    check(
        len(blob) <= rsjson.RESUME_LIMIT,
        "compressed resume within 256 bytes",
        str(len(blob)),
    )
    resumed = rsjson.RecordStream.from_resume(blob)
    check_eq(resumed.feed(b"\n"), [("item", big)], "compressed resume publishes the item")


def test_incompressible_open_record_refused():
    """State that cannot fit the budget raises instead of silently overflowing."""
    rng = random.Random(5)
    # Printable, non-JSON-special bytes: no RS/quote/backslash/newline, so the
    # record stays open inside its string and the payload is incompressible.
    safe = bytes(b for b in range(0x21, 0x7F) if b not in (0x22, 0x5C))
    noise = bytes(rng.choice(safe) for _ in range(3000))
    reader = rsjson.RecordStream()
    reader.feed(b'\x1e{"n": "')
    check_eq(reader.feed(noise), [], "noise stays inside the open string")
    check(len(reader._buf) > rsjson.RESUME_LIMIT, "buffer exceeds the budget")
    try:
        reader.resume_blob()
    except rsjson.ResumeTooLarge:
        _checks[0] += 1
    else:
        _checks[0] += 1
        _failures.append("oversized incompressible record was packed into the budget")


def test_bad_resume_rejected():
    cases = {
        "empty": b"",
        "short": b"RSJ",
        "bad magic": b"NOPE\x00\x00\x00\x00\x00\x00",
    }
    for name, blob in cases.items():
        try:
            rsjson.RecordStream.from_resume(blob)
        except rsjson.ResumeError:
            _checks[0] += 1
        else:
            _checks[0] += 1
            _failures.append(f"resume payload [{name}] was accepted")
    # A valid blob with truncated buffer must be rejected too.
    reader = rsjson.RecordStream()
    reader.feed(b'\x1e{"open": "val')
    blob = reader.resume_blob()
    try:
        rsjson.RecordStream.from_resume(blob[:-1])
    except rsjson.ResumeError:
        _checks[0] += 1
    else:
        _checks[0] += 1
        _failures.append("truncated resume buffer was accepted")


# ---------------------------------------------------------------------------

def main():
    tests = [value for name, value in sorted(globals().items()) if name.startswith("test_")]
    for test in tests:
        try:
            test()
        except Exception:
            _failures.append(f"{test.__name__} raised:\n{traceback.format_exc()}")
    total = _checks[0]
    if _failures:
        print(f"FAIL: {len(_failures)} failure(s) over {total} checks")
        for failure in _failures[:5]:
            text = failure if len(failure) <= 1500 else failure[:1500] + " ..."
            print(" -", text)
        if len(_failures) > 5:
            print(f" ... {len(_failures) - 5} more")
        return 1
    print(f"OK: {total} checks passed across {len(tests)} tests")
    return 0


if __name__ == "__main__":
    sys.exit(main())
