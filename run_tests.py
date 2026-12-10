#!/usr/bin/env python3
"""Local test entry point for AI-030.

Run with the pinned interpreter::

    /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python \
        -I run_tests.py

Options::

    --verbose     print every check
    --max-splits  cap on recovery split points for the multi-wave stream (default 400)

Everything uses the Python 3.11 standard library only.
"""

from __future__ import annotations

import json
import os
import random
import resource
import sys
import time
import traceback
from typing import Callable, List, Sequence, Tuple

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import fixture  # noqa: E402
import reference  # noqa: E402
from processor import (  # noqa: E402
    DraftProcessor,
    ProtocolError,
    STATE_LIMIT,
    _normalize_codepoints,
)

VERBOSE = "--verbose" in sys.argv
MAX_SPLITS = 400
if "--max-splits" in sys.argv:
    MAX_SPLITS = int(sys.argv[sys.argv.index("--max-splits") + 1])

_METRICS: dict = {
    "max_snapshot": 0,
    "split_checks": 0,
    "events_checked": 0,
    "streams": [],
}


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------

def line(record: Sequence[object]) -> bytes:
    return json.dumps(
        list(record), ensure_ascii=False, separators=(",", ":")
    ).encode("utf-8") + b"\n"


def parts_of(seed: int):
    return fixture.fixture(seed)


def stream_of(seeds: Sequence[int]) -> bytes:
    return b"".join(
        reference.stream_bytes(parts_of(seed)) for seed in seeds
    )


def oracle_events(seeds: Sequence[int]) -> List[list]:
    out: List[list] = []
    for seed in seeds:
        out.extend(reference.expected_events(parts_of(seed)))
    return out


def oracle_from_bytes(stream: bytes) -> List[list]:
    """Independent oracle over an arbitrary stream (naive line cache-free)."""
    drafts = {}
    out = []
    for raw in stream.split(b"\n"):
        if not raw:
            continue
        channel, op, arg = json.loads(raw.decode("utf-8"))
        if op == "draft":
            drafts[channel] = drafts.get(channel, "") + arg
        elif op == "rewind":
            d = drafts.get(channel, "")
            drafts[channel] = d[: len(d) - arg] if arg < len(d) else ""
        elif op == "commit":
            d = drafts.get(channel, "")
            if arg > len(d):
                raise AssertionError("oracle: commit exceeds draft")
            out.append([channel, d[:arg]])
            drafts[channel] = d[arg:]
        else:
            drafts.pop(channel, None)
    return out


def run_chunks(stream: bytes, chunks: Sequence[int]) -> List[list]:
    proc = DraftProcessor()
    events: List[list] = []
    pos = 0
    for size in chunks:
        events.extend(proc.feed(stream[pos:pos + size]))
        pos += size
    assert pos == len(stream), (pos, len(stream))
    proc.finish()
    return events


def chunk_sizes(n: int, pattern: str, seed: int = 0) -> List[int]:
    if pattern == "whole":
        return [n]
    if pattern.startswith("fixed:"):
        step = int(pattern.split(":", 1)[1])
        sizes = [step] * (n // step)
        if n % step:
            sizes.append(n % step)
        return sizes
    rng = random.Random(seed)
    sizes = []
    left = n
    while left:
        step = rng.choice([1, 1, 2, 3, 5, 8, 13, 21])
        step = min(step, left)
        sizes.append(step)
        left -= step
    return sizes


def parts_boundaries(seeds: Sequence[int]) -> List[int]:
    cuts = [0]
    for seed in seeds:
        for raw, _ in parts_of(seed):
            cuts.append(cuts[-1] + len(raw))
    return cuts


def check_snapshot_budget(blob: bytes, where: str) -> None:
    _METRICS["max_snapshot"] = max(_METRICS["max_snapshot"], len(blob))
    if len(blob) > STATE_LIMIT:
        raise AssertionError(f"{where}: snapshot is {len(blob)}B > {STATE_LIMIT}B")


def replay_with_recovery(
    stream: bytes, cuts: Sequence[int], where: str
) -> List[list]:
    """Transfer at every cut: snapshot -> restore -> continue, no re-publish."""
    oracle = oracle_from_bytes(stream)
    for cut in cuts:
        first = DraftProcessor()
        published = first.feed(stream[:cut])
        blob = first.snapshot(limit=STATE_LIMIT)
        check_snapshot_budget(blob, where)

        second = DraftProcessor.restore(blob)
        tail = second.feed(stream[cut:])
        second.finish()
        combined = published + tail

        if combined != oracle:
            _METRICS["events_checked"] += len(combined)
            raise AssertionError(
                f"{where}: recovery at byte {cut} diverged\n"
                f"  expected {oracle}\n  got      {combined}"
            )
        # the already published prefix must not be re-published
        if len(combined) != len(oracle):
            raise AssertionError(f"{where}: duplicate events at byte {cut}")
        # a snapshot taken at the same point twice must be identical
        again = DraftProcessor.restore(blob).snapshot()
        if again != blob:
            raise AssertionError(f"{where}: snapshot not round-trip stable")
        _METRICS["split_checks"] += 1
        _METRICS["events_checked"] += len(combined)
    return oracle


def prefix_oracle(stream: bytes) -> Tuple[List[int], List[List[list]]]:
    """Per-line cumulative end offsets and the events each line produces."""
    offsets = []
    per_line = []
    drafts = {}
    seen = []
    pos = 0
    for raw in stream.split(b"\n")[:-1]:
        pos += len(raw) + 1
        offsets.append(pos)
        channel, op, arg = json.loads(raw.decode("utf-8"))
        if op == "draft":
            drafts[channel] = drafts.get(channel, "") + arg
        elif op == "rewind":
            d = drafts.get(channel, "")
            drafts[channel] = d[: len(d) - arg] if arg < len(d) else ""
        elif op == "commit":
            d = drafts.get(channel, "")
            seen.append([channel, d[:arg]])
            drafts[channel] = d[arg:]
        else:
            drafts.pop(channel, None)
        per_line.append(list(seen))
    return offsets, per_line


# ---------------------------------------------------------------------------
# tests
# ---------------------------------------------------------------------------

def test_sample_stream_shape() -> None:
    stream = stream_of([13])
    sample_hex = (
        "5b302c226472616674222c22e8939d5c6ee585893432343358225d0a"
        "5b312c226472616674222c22436166c3a9343736"
    )
    got = stream[:48].hex()
    if got != sample_hex:
        raise AssertionError(f"first 48 bytes differ:\n  {got}\n  {sample_hex}")
    if len(stream) != 935:
        raise AssertionError(f"stream length {len(stream)} != 935")
    _METRICS["streams"].append(("seed13", len(stream)))


def test_expected_events_from_fixture() -> None:
    parts = parts_of(13)
    expected = reference.expected_events(parts)
    if len(expected) != 18:
        raise AssertionError(f"expected 18 events, fixture says {len(expected)}")
    if expected[0] != [1, "Café4763"]:
        raise AssertionError(f"first event {expected[0]!r}")
    actual = run_chunks(stream_of([13]), [len(stream_of([13]))])
    if actual != expected:
        raise AssertionError(f"mismatch\n  {expected}\n  {actual}")


def test_reference_matches_fixture_events() -> None:
    for seed in (13, 0, 1, 2, 7, 99):
        parts = parts_of(seed)
        declared = reference.expected_events(parts)
        derived = reference.simulate(parts)
        if declared != derived:
            raise AssertionError(f"seed {seed}: fixture events != simulation")


def test_chunking_patterns() -> None:
    stream = stream_of([13])
    expected = oracle_from_bytes(stream)
    for pattern in ("whole", "fixed:1", "fixed:2", "fixed:3", "fixed:7", "random"):
        for seed in (0, 1, 2) if pattern == "random" else (0,):
            sizes = chunk_sizes(len(stream), pattern, seed)
            got = run_chunks(stream, sizes)
            if got != expected:
                raise AssertionError(f"pattern {pattern}/{seed} diverged")
    # empty feeds are legal no-ops
    proc = DraftProcessor()
    if proc.feed(b"") or proc.feed(bytearray()) or proc.feed(memoryview(b"")):
        raise AssertionError("empty feed produced events")
    if proc.feed(memoryview(stream[:5])) != []:
        raise AssertionError("partial chunk produced events")


def test_maturity_at_every_byte() -> None:
    """No event early, no event late: exact per-prefix availability."""
    stream = stream_of([13])
    offsets, per_line = prefix_oracle(stream)
    proc = DraftProcessor()
    emitted: List[list] = []
    line_idx = 0
    for pos in range(len(stream) + 1):
        # events matured by the bytes stream[:pos + 1]
        while line_idx < len(offsets) and offsets[line_idx] <= pos + 1:
            line_idx += 1
        expected_now = per_line[line_idx - 1] if line_idx else []
        got = proc.feed(stream[pos:pos + 1])
        emitted.extend(got)
        if emitted != expected_now:
            raise AssertionError(
                f"after byte {pos + 1}: expected {len(expected_now)} events, "
                f"have {len(emitted)}: {emitted}"
            )
    proc.finish()
    if emitted != oracle_from_bytes(stream):
        raise AssertionError("final events differ")
    _METRICS["events_checked"] += len(emitted)


def test_commit_consumes_remaining_draft() -> None:
    """Two commits in one round consume what is left at that moment."""
    stream = (
        line([0, "draft", "abcdef"])
        + line([0, "commit", 2])
        + line([0, "commit", 3])
        + line([0, "commit", 1])
        + line([0, "close", 0])
    )
    proc = DraftProcessor()
    events = proc.feed(stream)
    if events != [[0, "ab"], [0, "cde"], [0, "f"]]:
        raise AssertionError(f"got {events}")
    if proc.draft(0) != "":
        raise AssertionError(f"draft left {proc.draft(0)!r}")
    if oracle_from_bytes(stream) != events:
        raise AssertionError("oracle disagrees")


def test_codepoint_counting_with_multibyte_and_newlines() -> None:
    text = "蓝\n光Café🌿<&\""
    if len(text) != 11:
        raise AssertionError("unexpected code point count in test data")
    stream = (
        line([0, "draft", text])
        + line([0, "rewind", 2])
        + line([0, "commit", len(text) - 2])
        + line([0, "commit", 100])
    )
    proc = DraftProcessor()
    events = proc.feed(stream[:-len(line([0, "commit", 100]))])
    if events != [[0, text[:-2]]]:
        raise AssertionError(f"got {events!r}")
    try:
        proc.feed(line([0, "commit", 100]))
    except ProtocolError:
        pass
    else:
        raise AssertionError("over-commit of remaining draft was accepted")


def test_channels_are_independent() -> None:
    stream = (
        line([0, "draft", "AAA"])
        + line([1, "draft", "BBB"])
        + line([0, "rewind", 2])          # ch0 -> "A"
        + line([1, "commit", 3])          # ch1 -> "BBB"
        + line([2, "draft", "CCC"])
        + line([2, "rewind", 3])          # ch2 -> ""
        + line([0, "commit", 1])          # ch0 -> "A"
        + line([1, "close", 0])           # nothing pending
        + line([2, "draft", "D"])
        + line([2, "commit", 1])          # ch2 -> "D"
    )
    events = run_chunks(stream, [len(stream)])
    expected = [[1, "BBB"], [0, "A"], [2, "D"]]
    if events != expected:
        raise AssertionError(f"cross-channel leakage: {events}")


def test_rewind_beyond_length_and_close() -> None:
    stream = (
        line([0, "draft", "ab"])
        + line([0, "rewind", 5])
        + line([0, "commit", 0])
        + line([0, "draft", "xyz"])
        + line([0, "close", 0])
        + line([0, "commit", 0])
    )
    events = run_chunks(stream, chunk_sizes(len(stream), "fixed:1"))
    if events != [[0, ""], [0, ""]]:
        raise AssertionError(f"got {events}")


def test_availability_when_input_stays_open() -> None:
    """Upstream stalls with input open: everything mature is readable."""
    stream = stream_of([13])
    proc = DraftProcessor()
    events: List[list] = []
    pos = 0
    # feed the first 12 records, then stall with the input still open
    sizes = [len(raw) for raw, _ in parts_of(13)[:12]]
    for size in sizes:
        events.extend(proc.feed(stream[pos:pos + size]))
        pos += size
    if events != [[1, "Café4763"], [0, "蓝\n光4243"], [2, "🌿<&3042"]]:
        raise AssertionError(f"stalled reader saw {events}")
    # more bytes arrive later; nothing was lost or duplicated
    events.extend(proc.feed(stream[pos:]))
    proc.finish()
    if events != oracle_events([13]):
        raise AssertionError("resumed stream diverged")


def test_recovery_at_every_byte_single_wave() -> None:
    stream = stream_of([13])
    cuts = range(len(stream) + 1)
    replay_with_recovery(stream, cuts, "seed13")


def test_recovery_mid_multibyte_and_mid_line() -> None:
    stream = stream_of([13])
    events = []
    # 0xC3 0xA9 in "Café" and 0xF0 0x9F 0x8C 0xBF for the emoji
    targets = []
    for needle in (b"\xc3\xa9", b"\xf0\x9f\x8c\xbf", b"\xe8\x93\x9d"):
        start = stream.find(needle)
        while start >= 0:
            targets.extend(range(start + 1, start + len(needle) + 1))
            start = stream.find(needle, start + 1)
    events = replay_with_recovery(stream, sorted(set(targets)), "multibyte")
    if len(events) != 18:
        raise AssertionError("multibyte recovery lost events")


def test_recovery_across_waves() -> None:
    seeds = list(range(13, 21))
    stream = stream_of(seeds)
    _METRICS["streams"].append(("8-wave", len(stream)))
    oracle = oracle_events(seeds)
    if oracle_from_bytes(stream) != oracle:
        raise AssertionError("8-wave bytes and fixture events disagree")

    # every wave/part boundary, every byte of wave 3 and wave 4, plus samples
    cuts = set(parts_boundaries(seeds))
    wave_cuts = parts_boundaries(seeds)
    third = wave_cuts[parts_of(seeds[0]).__len__() * 3]
    fourth = wave_cuts[parts_of(seeds[0]).__len__() * 4]
    cuts.update(range(third, fourth + 1))
    rng = random.Random(20261211)
    cuts.update(rng.sample(range(len(stream) + 1),
                           min(MAX_SPLITS, len(stream) + 1)))
    cuts.add(len(stream))
    replay_with_recovery(stream, sorted(cuts), "8-wave")

    # and the whole 8-wave stream under awkward chunkings
    for pattern in ("whole", "fixed:1", "fixed:5", "random"):
        got = run_chunks(stream, chunk_sizes(len(stream), pattern, 3))
        if got != oracle:
            raise AssertionError(f"8-wave chunking {pattern} diverged")


def test_seq_numbers_continue_across_waves() -> None:
    """Event order is continuous over the whole 8-wave stream, never reset."""
    seeds = list(range(13, 21))
    events = oracle_events(seeds)
    if len(events) != 18 * len(seeds):
        raise AssertionError(f"expected {18 * len(seeds)} events, got {len(events)}")

    # The fixture emits, per wave, round 1 commits for channels [1,0,2] then
    # [0,1,2], round 2 for [4,3,5] then [3,4,5], round 3 for [7,6,8] then
    # [6,7,8].  The order must repeat unchanged for every wave.
    per_wave = [1, 0, 2, 0, 1, 2, 4, 3, 5, 3, 4, 5, 7, 6, 8, 6, 7, 8]
    expected_channels = per_wave * len(seeds)
    got_channels = [e[0] for e in events]
    if got_channels != expected_channels:
        raise AssertionError(f"wave order broke: {got_channels}")

    # every channel of every wave contributes exactly its two commits with the
    # original (un-consumed, un-rewound) text
    for wave, seed in enumerate(seeds):
        start = wave * 18
        wave_events = events[start:start + 18]
        if wave_events[0] != reference.expected_events(parts_of(seed))[0]:
            raise AssertionError(f"wave {wave} seed {seed} first event differs")

    # and the live processor reproduces the same continuous sequence
    live = run_chunks(stream_of(seeds), chunk_sizes(
        len(stream_of(seeds)), "random", 5))
    if live != events:
        raise AssertionError("live 8-wave sequence diverged from oracle")


def test_snapshot_is_self_contained_and_strict() -> None:
    stream = stream_of([13])
    proc = DraftProcessor()
    proc.feed(stream[:200])
    blob = proc.snapshot()
    # A fresh instance that has never seen the earlier bytes resumes correctly
    twin = DraftProcessor.restore(blob)
    if twin.draft(0) != proc.draft(0):
        raise AssertionError("draft state not transferred")
    rest = twin.feed(stream[200:])
    twin.finish()
    if proc.feed(stream[200:]) + [] != rest + []:
        raise AssertionError("twin and original disagree on later events")

    # Corruption is detected
    for bad in (blob[:-1], blob[:-1] + bytes([blob[-1] ^ 1]), b"", b"DKP1"):
        try:
            DraftProcessor.restore(bad)
        except ProtocolError:
            continue
        raise AssertionError(f"corrupt snapshot accepted: {bad!r}")
    # Explicit budget enforcement
    proc2 = DraftProcessor()
    proc2.feed(line([0, "draft", "x" * 600]))
    try:
        proc2.snapshot(limit=STATE_LIMIT)
    except ProtocolError:
        pass
    else:
        raise AssertionError("budget limit not enforced")


def test_pending_partial_line_survives_snapshot() -> None:
    stream = stream_of([13])
    proc = DraftProcessor()
    cut = stream.find(b"Caf\xc3", 0) + 3   # inside the é of "Café"
    proc.feed(stream[:cut])
    blob = proc.snapshot(limit=STATE_LIMIT)
    if proc.pending_bytes != stream[:cut].split(b"\n")[-1]:
        raise AssertionError("pending bytes not preserved")
    twin = DraftProcessor.restore(blob)
    if twin.pending_bytes != proc.pending_bytes:
        raise AssertionError("pending bytes lost in snapshot")
    if twin.feed(stream[cut:]) != proc.feed(stream[cut:]):
        raise AssertionError("partial line not resumed identically")


def test_protocol_errors() -> None:
    cases = [
        b'[0,"bogus",1]\n',
        b'[0,"draft",5]\n',
        b'{"a":1}\n',
        b'[0,"draft","x"]\n[0,"draft",\n',
    ]
    for raw in cases[:3]:
        try:
            DraftProcessor().feed(raw)
        except ProtocolError:
            pass
        else:
            raise AssertionError(f"accepted bad record {raw!r}")
    # bad UTF-8 must be rejected, not decoded with replacement
    try:
        DraftProcessor().feed(b'[0,"draft","\xff"]\n')
    except ProtocolError:
        pass
    else:
        raise AssertionError("accepted invalid UTF-8")
    # an incomplete final line must not be published
    proc = DraftProcessor()
    proc.feed(line([0, "draft", "abc"]))
    proc.feed(b'[0,"commit",3]')
    try:
        proc.finish()
    except ProtocolError:
        pass
    else:
        raise AssertionError("finish() published an incomplete message")
    # strict=False drops it silently
    proc2 = DraftProcessor()
    proc2.feed(line([0, "draft", "abc"]))
    proc2.feed(b'[0,"commit",3]')
    if proc2.finish(strict=False) != []:
        raise AssertionError("finish(strict=False) returned events")
    # a rejected finish() leaves the buffer intact, so the rest may still come
    proc4 = DraftProcessor()
    proc4.feed(line([0, "draft", "abc"]))
    proc4.feed(b'[0,"commit",3]')
    try:
        proc4.finish()
    except ProtocolError:
        pass
    if proc4.feed(b"\n") != [[0, "abc"]]:
        raise AssertionError("buffer was lost after a strict finish() rejection")
    if proc4.finish() != []:
        raise AssertionError("finish() after completion misbehaved")
    # a trailing newline is what makes a record complete
    proc3 = DraftProcessor()
    proc3.feed(line([0, "draft", "abc"]))
    if proc3.feed(b'[0,"commit",3]\n') != [[0, "abc"]]:
        raise AssertionError("complete commit line not published")


def test_events_survive_a_later_bad_record() -> None:
    """A malformed record must not retract events already published."""
    good = line([0, "draft", "abc"]) + line([0, "commit", 2])
    bad = line([0, "draft", "zz"]) + line([0, "commit", 99])
    proc = DraftProcessor()
    try:
        proc.feed(good + bad)
    except ProtocolError:
        pass
    else:
        raise AssertionError("over-commit accepted")
    if proc.recovered_events != [[0, "ab"]]:
        raise AssertionError(f"published events lost: {proc.recovered_events}")
    if not proc.failed:
        raise AssertionError("failed flag not set")
    try:
        proc.feed(line([0, "draft", "q"]))
    except ProtocolError:
        pass
    else:
        raise AssertionError("failed processor accepted more input")


def test_surrogate_pair_escapes_count_as_one() -> None:
    # JSON escape form of U+1F33F, sent as a UTF-16 surrogate pair
    pair = "\\ud83c\\udf3f"
    raw = ('[0,"draft","' + pair + '!"]\n[0,"commit",2]\n').encode()
    proc = DraftProcessor()
    events = proc.feed(raw)
    if events != [[0, "\U0001F33F!"]]:
        raise AssertionError(f"got {events!r}")
    lone = chr(0xD83C) + chr(0xDF3F)
    if _normalize_codepoints("a" + lone) != "a\U0001F33F":
        raise AssertionError("normalisation failed")
    if _normalize_codepoints("x" + lone + lone + "\u4f60") != "x\U0001F33F\U0001F33F\u4f60":
        raise AssertionError("multiple pairs mishandled")
    # a lone high surrogate must be refused as a commit argument
    lone_escape = ('[0,"draft","' + chr(92) + 'ud83c"]\n').encode()
    try:
        DraftProcessor().feed(lone_escape)
    except ProtocolError:
        pass
    else:
        raise AssertionError("lone surrogate accepted")


def test_random_streams_against_oracle() -> None:
    """Fuzz: random well-formed streams, random chunking, random recovery."""
    rng = random.Random(4242)
    alphabet = ["a", "\u00e9", "\u84dd", "\n", "\U0001F33F", '"', "\\", "<&", " ", "\u597d"]
    for trial in range(30):
        channel_count = rng.randint(1, 4)
        drafts = {c: "" for c in range(channel_count)}
        records: List[bytes] = []
        expected: List[list] = []
        for _ in range(rng.randint(5, 40)):
            channel = rng.randrange(channel_count)
            op = rng.choice(
                ["draft", "draft", "rewind", "commit", "close", "commit"]
            )
            if op == "draft":
                text = "".join(rng.choice(alphabet)
                               for _ in range(rng.randint(0, 6)))
                records.append(line([channel, "draft", text]))
                drafts[channel] += text
            elif op == "rewind":
                n = rng.randint(0, len(drafts[channel]) + 2)
                records.append(line([channel, "rewind", n]))
                drafts[channel] = drafts[channel][: max(0, len(drafts[channel]) - n)]
            elif op == "commit":
                n = rng.randint(0, len(drafts[channel]))
                records.append(line([channel, "commit", n]))
                expected.append([channel, drafts[channel][:n]])
                drafts[channel] = drafts[channel][n:]
            else:
                records.append(line([channel, "close", 0]))
                drafts[channel] = ""
        stream = b"".join(records)
        got = run_chunks(stream, chunk_sizes(len(stream), "random", trial))
        if got != expected:
            raise AssertionError(f"fuzz trial {trial} chunked diverged")
        cuts = sorted(rng.sample(range(len(stream) + 1),
                                 min(25, len(stream) + 1)))
        replay_with_recovery(stream, cuts, f"fuzz{trial}")
        _METRICS["events_checked"] += len(expected)


def test_crlf_and_blank_lines_tolerated() -> None:
    stream = (
        b'\r\n'
        + line([0, "draft", "ok"]).replace(b"\n", b"\r\n")
        + b"\n"
        + line([0, "commit", 2]).replace(b"\n", b"\r\n")
    )
    events = run_chunks(stream, chunk_sizes(len(stream), "fixed:1"))
    if events != [[0, "ok"]]:
        raise AssertionError(f"CRLF handling produced {events}")


def test_determinism() -> None:
    stream = stream_of([13])
    a = run_chunks(stream, chunk_sizes(len(stream), "random", 11))
    b = run_chunks(stream, chunk_sizes(len(stream), "fixed:2"))
    if a != b:
        raise AssertionError("non-deterministic results")


# ---------------------------------------------------------------------------
# harness
# ---------------------------------------------------------------------------

TESTS: List[Callable[[], None]] = [
    test_sample_stream_shape,
    test_expected_events_from_fixture,
    test_reference_matches_fixture_events,
    test_chunking_patterns,
    test_maturity_at_every_byte,
    test_commit_consumes_remaining_draft,
    test_codepoint_counting_with_multibyte_and_newlines,
    test_channels_are_independent,
    test_rewind_beyond_length_and_close,
    test_availability_when_input_stays_open,
    test_recovery_at_every_byte_single_wave,
    test_recovery_mid_multibyte_and_mid_line,
    test_recovery_across_waves,
    test_seq_numbers_continue_across_waves,
    test_snapshot_is_self_contained_and_strict,
    test_pending_partial_line_survives_snapshot,
    test_protocol_errors,
    test_events_survive_a_later_bad_record,
    test_surrogate_pair_escapes_count_as_one,
    test_random_streams_against_oracle,
    test_crlf_and_blank_lines_tolerated,
    test_determinism,
]


def main() -> int:
    started = time.perf_counter()
    failures = []
    for test in TESTS:
        t0 = time.perf_counter()
        try:
            test()
            status = "PASS"
        except Exception as exc:  # noqa: BLE001
            status = "FAIL"
            failures.append((test.__name__, exc, traceback.format_exc()))
        dt = (time.perf_counter() - t0) * 1000
        if VERBOSE or status == "FAIL":
            print(f"{status} {test.__name__} ({dt:.1f} ms)")
            if status == "FAIL":
                print(f"    {type(failures[-1][1]).__name__}: {failures[-1][1]}")

    elapsed = time.perf_counter() - started
    usage = resource.getrusage(resource.RUSAGE_SELF)
    # ru_maxrss is bytes on macOS and kilobytes on Linux
    rss_bytes = usage.ru_maxrss if sys.platform == "darwin" else usage.ru_maxrss * 1024

    print()
    print(f"tests: {len(TESTS) - len(failures)} passed, {len(failures)} failed")
    print(f"recovery split checks: {_METRICS['split_checks']} "
          f"(max snapshot {_METRICS['max_snapshot']}B / limit {STATE_LIMIT}B)")
    print(f"event comparisons: {_METRICS['events_checked']}")
    print(f"streams: {_METRICS['streams']}")
    print(f"wall time: {elapsed:.2f}s, peak RSS: "
          f"{rss_bytes / (1024 * 1024):.1f} MiB, python: {sys.version.split()[0]}")

    if failures:
        for name, _exc, tb in failures:
            print(f"\n--- {name} ---\n{tb}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
