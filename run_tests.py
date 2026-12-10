#!/usr/bin/env python3
"""Local acceptance entry point for AI-023: 含真实换行的CSV标签何时成为一条样本.

Run with the task's designated interpreter (the platform verification command
is exactly this, with cwd = the copied workspace)::

    /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python run_tests.py

The script checks the public contract in ``question.json`` against the bundled
``fixture.py`` generator and the streaming parser in ``solution.py``:

* ``fixture(seed)`` segment replay: feeding each ``(raw, events)`` segment in
  order must return exactly that segment's ``events`` (one field array per
  row), item by item, for many seeds;
* arbitrary chunking -- whole stream, byte-wise, fixed sizes, random splits
  (including empty reads) and merged whole segments -- gives identical records;
* immediacy / no over-publication: at **every** byte offset of the seed-13
  stream, a fresh parser fed the prefix must publish exactly the records whose
  maturity byte (the final LF of the row's CRLF) has arrived -- zero under-
  and zero over-publish while the upstream is still open and paused;
* CR/LF and quote split boundaries, including split between CR and LF and a
  burst that covers the previous row's tail plus the next row's opening quote;
* input stopped inside a quoted field never produces that sample; the public
  48-byte head (complete first row + partial second row) publishes only row 0;
* synthetic RFC-4180 edge cases and a randomized property comparison against
  the original row arrays (and against ``csv.reader`` on complete streams);
* scale / resource readings and a CLI smoke test.

It uses only the Python 3.11 standard library plus the local ``fixture`` and
``solution`` modules.  It prints every check, writes ``test_results.json`` next
to this file, and exits non-zero if any check fails.
"""

from __future__ import annotations

import csv
import io
import json
import os
import random
import resource
import subprocess
import sys
import time
import tracemalloc
from typing import Any, Callable

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import fixture  # noqa: E402
import solution  # noqa: E402
from solution import CR, LF, QUOTE, CsvStreamParser, parse_chunks, parse_records  # noqa: E402

SEED_PUBLIC = 13
SEED_BASE = 13
N_SEEDS_CONTRACT = 81
N_SEEDS_CHUNK = 31

_RESULTS: list[dict[str, Any]] = []


# --------------------------------------------------------------------- helpers
def assert_equal(got: Any, want: Any, where: str = "") -> None:
    if got != want:
        raise AssertionError(
            f"{where + chr(10) if where else ''}  got = {got!r}\n  want= {want!r}"
        )


# --------------------------------------------------------------------- helpers
def build_stream(seed: int):
    """Concatenate fixture parts.

    Returns ``(stream, expected_flat, maturities)`` where ``maturities[k]`` is
    the 1-based byte offset at the end of part ``k`` -- the position of the
    final LF of that row's terminating CRLF, i.e. the maturity position of
    event ``k``.
    """
    parts = fixture.fixture(seed)
    stream = b""
    expected: list[list[str]] = []
    maturities: list[int] = []
    for raw, events in parts:
        stream += raw
        expected.extend(events)
        maturities.append(len(stream))
    return stream, expected, maturities, parts


def feed_all(chunks: Any, parser: CsvStreamParser | None = None):
    parser = parser or CsvStreamParser()
    out: list[list[str]] = []
    for chunk in chunks:
        out.extend(parser.feed(chunk))
    return parser, out


def byte_chunks(data: bytes):
    return (bytes([b]) for b in data)


def fixed_chunks(data: bytes, size: int):
    return (data[i : i + size] for i in range(0, len(data), size))


def random_chunks(data: bytes, rng: random.Random):
    """Arbitrary splits, with empty reads and occasional oversized merges."""
    out: list[bytes] = []
    pos = 0
    while pos < len(data):
        if rng.random() < 0.12:
            out.append(b"")  # an empty read must be a no-op
        step = rng.choice([1, 1, 2, 3, 4, 5, 8, 13, 21, 34, 55, 89, 144, 256])
        out.append(data[pos : pos + step])
        pos += step
    if rng.random() < 0.5:
        out.append(b"")
    return out


def merged_segment_chunks(parts, rng: random.Random):
    """Group whole fixture segments into bursts of 1..4 merged rows."""
    chunks: list[bytes] = []
    i = 0
    while i < len(parts):
        span = rng.choice([1, 1, 1, 2, 3, 4])
        group = b"".join(raw for raw, _ in parts[i : i + span])
        chunks.append(group)
        i += span
    return chunks


def expected_prefix(expected, maturities, cut: int) -> list[list[str]]:
    return [rec for k, rec in enumerate(expected) if cut >= maturities[k]]


# ----------------------------------------------------------------------- tests
def test_public_sample_contract() -> str:
    """question.json 的随题样例：48 字节流首、第一项事件、总事件数。"""
    sample_hex = (
        "302c22e8939d0ae58589343234330d0a436166c3a934373633222c22612c22"
        "22622222220d0a312c22436166c3a93330"
    )
    head = bytes.fromhex(sample_hex)
    stream, expected, maturities, parts = build_stream(SEED_PUBLIC)

    assert len(head) == 48, len(head)
    assert head == stream[:48], "published 48-byte head must equal stream[:48]"
    assert maturities[0] == len(parts[0][0]) == 38, maturities[0]

    first_wanted = ["0", "蓝\n光4243\r\nCafé4763", 'a,"b"']
    assert_equal(expected[0], first_wanted, "first published event")
    # Pin the exact control characters: one bare LF inside 蓝光 and one CRLF
    # joining the two generated samples -- both must survive verbatim.
    assert expected[0][1].encode("utf-8") == (
        "蓝\n光4243\r\nCafé4763".encode("utf-8")
    )
    assert len(expected) == 12, len(expected)
    assert len(fixture.fixture(SEED_PUBLIC)) == 12

    # The 48-byte head contains the complete first row (38 bytes, CRLF at
    # offset 38) plus 10 bytes of row 2 (`1,"Café30`, inside its quoted field).
    parser = CsvStreamParser()
    got = parser.feed(head)
    assert_equal(got, [first_wanted], "feed(48-byte head) must publish row 0 only")
    assert_equal(parser.close(), [], "truncated row 2 held at EOF flush")

    # Byte-wise delivery of the same head gives the same single event.
    p2, got_bw = feed_all(byte_chunks(head))
    assert_equal(got_bw, [first_wanted], "byte-wise 48-byte head")
    assert_equal(p2.close(), [], "byte-wise truncated row held")

    # Completing row 2 from the remainder publishes exactly the rest.
    rest = stream[48:]
    got_rest = parser.feed(rest)
    assert_equal(got_rest, expected[1:], "remainder after 48-byte head")
    assert_equal(parser.close(), [], "final close after complete stream")
    return "head==stream[:48]; first event exact; 12 events; prefix publishes 1/12"


def test_fixture_segment_events_many_seeds() -> str:
    """逐段回放 fixture(seed)：每段 feed 的返回必须逐项等于该段 events。"""
    total_events = 0
    for seed in range(N_SEEDS_CONTRACT):
        parts = fixture.fixture(seed)
        parser = CsvStreamParser()
        cumulative: list[list[str]] = []
        for j, (raw, events) in enumerate(parts):
            assert raw.endswith(b"\r\n"), f"seed {seed} part {j} lacks CRLF"
            newly = parser.feed(raw)
            assert_equal(
                newly, events,
                f"seed {seed} segment {j} ({len(raw)} bytes)",
            )
            cumulative.extend(newly)
        flat = [ev for _, evs in parts for ev in evs]
        assert_equal(cumulative, flat, f"seed {seed} cumulative")
        assert parser.records_emitted == len(parts), "emitted counter"
        assert_equal(parser.close(), [], f"seed {seed} close after full replay")
        total_events += len(flat)

        # One-shot convenience API on the concatenated wire bytes.
        stream = b"".join(raw for raw, _ in parts)
        assert_equal(parse_records(stream), flat, f"seed {seed} parse_records")
    return f"{N_SEEDS_CONTRACT} seeds, {total_events} segment events"


def test_chunkings() -> str:
    """整块 / 逐字节 / 固定块 / 随机切分 / 合并分段结果完全一致。"""
    rounds = 0
    for seed in range(N_SEEDS_CHUNK):
        stream, expected, _, parts = build_stream(seed)

        _, got_whole = feed_all([stream])
        assert_equal(got_whole, expected, f"seed {seed} whole")
        rounds += 1

        _, got_byte = feed_all(byte_chunks(stream))
        assert_equal(got_byte, expected, f"seed {seed} byte-wise")
        rounds += 1

        for size in (1, 2, 3, 4, 7, 8, 13, 16, 32, 64, 128, 256, 512):
            _, got = feed_all(fixed_chunks(stream, size))
            assert_equal(got, expected, f"seed {seed} fixed size {size}")
            rounds += 1

        for trial in range(25):
            rng = random.Random(seed * 1000 + trial)
            chunks = random_chunks(stream, rng)
            _, got = feed_all(chunks)
            assert_equal(got, expected, f"seed {seed} random trial {trial}")
            rounds += 1

        for trial in range(10):
            rng = random.Random(seed * 77 + trial + 1)
            chunks = merged_segment_chunks(parts, rng)
            _, got = feed_all(chunks)
            assert_equal(got, expected, f"seed {seed} merged segments trial {trial}")
            rounds += 1

        # parse_chunks convenience over the same random splits.
        rng = random.Random(seed ^ 0x5EED)
        assert_equal(
            parse_chunks(random_chunks(stream, rng)), expected,
            f"seed {seed} parse_chunks",
        )
        rounds += 1
    return f"{rounds} chunking runs across {N_SEEDS_CHUNK} seeds"


def test_exhaustive_pause_offsets() -> str:
    """每个字节偏移暂停：已到达字节对应的成熟事件欠0、多0。"""
    checked_offsets = 0
    for seed in (SEED_PUBLIC, 0, 42, 77):
        stream, expected, maturities, _ = build_stream(seed)
        for cut in range(len(stream) + 1):
            parser = CsvStreamParser()
            got = parser.feed(stream[:cut])  # open upstream, no close()
            want = expected_prefix(expected, maturities, cut)
            assert_equal(got, want, f"seed {seed} pause at offset {cut}")
            checked_offsets += 1

        # The one-byte-before / at-maturity pair for every event boundary.
        for k, mat in enumerate(maturities):
            early = CsvStreamParser().feed(stream[: mat - 1])
            assert_equal(early, expected[:k], f"seed {seed} before maturity {k}")
            at = CsvStreamParser().feed(stream[:mat])
            assert_equal(at, expected[: k + 1], f"seed {seed} at maturity {k}")

    # Every offset as a two-chunk split on ONE parser: cross-call ambiguity
    # (CR/LF, doubled quote, split UTF-8) must still reassemble exactly.
    stream, expected, _, _ = build_stream(SEED_PUBLIC)
    split_checks = 0
    for cut in range(len(stream) + 1):
        parser = CsvStreamParser()
        got = parser.feed(stream[:cut]) + parser.feed(stream[cut:])
        assert_equal(got, expected, f"two-chunk split at {cut}")
        assert_equal(parser.close(), [], f"close after split {cut}")
        split_checks += 1
    return f"{checked_offsets} pause offsets + {split_checks} two-chunk splits"


def test_incremental_chunk_fuzz() -> str:
    """随机多块行走：每个 chunk 到达后，已发布事件必须恰为已消费字节对应的成熟前缀。

    This is the stateful version of the pause-offset oracle: a single parser
    crosses many chunk calls (so CR/LF, doubled-quote and UTF-8 ambiguities
    persist across calls), and the cumulative output is checked after every
    arrival -- zero under-publish and zero over-publish at every step.
    """
    walks = 0
    for seed in range(60):
        stream, expected, maturities, _ = build_stream(seed)
        for trial in range(40):
            rng = random.Random(seed * 7919 + trial)
            parser = CsvStreamParser()
            accumulated: list[list[str]] = []
            consumed = 0
            while consumed < len(stream):
                if rng.random() < 0.1:
                    chunk = b""  # empty read must not change anything
                else:
                    step = rng.choice([1, 1, 2, 3, 5, 8, 13, 37, 100, 1000])
                    chunk = stream[consumed : consumed + step]
                    consumed += len(chunk)
                accumulated.extend(parser.feed(chunk))
                assert_equal(
                    accumulated,
                    expected_prefix(expected, maturities, consumed),
                    f"seed {seed} walk {trial} after {consumed}/{len(stream)} bytes",
                )
            assert consumed == len(stream)
            assert_equal(accumulated, expected, f"seed {seed} walk {trial} final")
            assert_equal(parser.close(), [], f"seed {seed} walk {trial} close")
            walks += 1

        # Random sorted cut points -> a partition into an arbitrary number of
        # chunks (including cuts inside multibyte characters and CRLF pairs).
        for trial in range(10):
            rng = random.Random(seed * 104729 + trial)
            cuts = sorted({0, len(stream)} | {rng.randrange(1, len(stream))
                                             for _ in range(rng.randrange(1, 30))})
            parser = CsvStreamParser()
            accumulated = []
            for a, b in zip(cuts, cuts[1:]):
                accumulated.extend(parser.feed(stream[a:b]))
                assert_equal(
                    accumulated, expected_prefix(expected, maturities, b),
                    f"seed {seed} cut-walk {trial} at {b}",
                )
            assert_equal(accumulated, expected, f"seed {seed} cut-walk {trial}")
            walks += 1
    return f"{walks} randomized incremental chunk walks (60 seeds)"


def test_crlf_quote_split_points() -> str:
    """CR/LF 之间、引号配对之间切分，不得丢记录或产生空记录。"""
    stream, expected, maturities, _ = build_stream(SEED_PUBLIC)
    checks = 0

    # Every record terminator is exactly the final CRLF of a fixture segment.
    for k, mat in enumerate(maturities):
        cr_pos = mat - 2  # 0-based index of CR; LF is mat-1
        assert stream[cr_pos] == CR and stream[cr_pos + 1] == LF
        row = expected[k]

        # Split exactly between CR and LF: CR-only chunk holds the record.
        p = CsvStreamParser()
        assert_equal(p.feed(stream[: cr_pos + 1]), expected[:k], f"CR split {k}")
        assert_equal(p.feed(stream[cr_pos + 1 :]), expected[k:], f"LF completes {k}")
        checks += 1

        # Three-way: prefix before CR, lone CR, LF + suffix.
        p = CsvStreamParser()
        a = p.feed(stream[:cr_pos])
        b = p.feed(stream[cr_pos : cr_pos + 1])
        c = p.feed(stream[cr_pos + 1 :])
        assert_equal(a + b, expected[:k], f"3-way CR {k} (CR chunk must not emit)")
        assert_equal(c, expected[k:], f"3-way LF {k}")
        checks += 1

    # Every quote byte in the stream as a split point (doubled quotes and
    # closing quotes are the ambiguity the state machine resolves).
    quote_positions = [i for i, b in enumerate(stream) if b == QUOTE]
    for i in quote_positions:
        p = CsvStreamParser()
        got = p.feed(stream[: i + 1]) + p.feed(stream[i + 1 :])
        assert_equal(got, expected, f"split at quote offset {i}")
        checks += 1

    # Every CR and LF byte as a two-chunk split.
    nl_positions = [i for i, b in enumerate(stream) if b in (CR, LF)]
    for i in nl_positions:
        p = CsvStreamParser()
        got = p.feed(stream[: i + 1]) + p.feed(stream[i + 1 :])
        assert_equal(got, expected, f"split at newline offset {i}")
        checks += 1
    return f"{checks} CR/LF/quote split probes ({len(quote_positions)} quotes)"


def test_burst_tail_plus_next_open_quote() -> str:
    """一次到达覆盖上一行后半段和下一行开引号：上一行即时可见，下一行不出。"""
    stream, expected, _, parts = build_stream(SEED_PUBLIC)
    starts: list[int] = []
    cursor = 0
    for raw, _ in parts:
        starts.append(cursor)
        cursor += len(raw)
    ends = [s + len(r) for s, (r, _) in zip(starts, parts)]

    scenarios = 0
    for j in range(len(parts) - 1):
        # First structural quote of part j+1 is the opening quote of its
        # second field (field 1 is an unquoted integer).
        next_raw = parts[j + 1][0]
        quote_in_part = next_raw.index(QUOTE)
        quote_abs = starts[j + 1] + quote_in_part
        assert stream[quote_abs] == QUOTE

        for tail in (1, 4, 12, 40):
            burst_start = max(starts[j], ends[j] - tail)
            prefix = stream[:burst_start]
            burst = stream[burst_start : quote_abs + 1]  # ends on next open quote
            suffix = stream[quote_abs + 1 :]

            p = CsvStreamParser()
            before = p.feed(prefix)
            assert_equal(before, expected[:j], f"burst j={j} tail={tail} prefix")
            burst_events = p.feed(burst)
            # Row j's CRLF lies inside the burst -> exactly row j matures;
            # row j+1 has only reached its opening quote -> held.
            assert_equal(
                burst_events, [expected[j]],
                f"burst j={j} tail={tail} must publish only row {j}",
            )
            after = p.feed(suffix)
            assert_equal(after, expected[j + 1 :], f"burst j={j} tail={tail} suffix")
            assert_equal(p.close(), [], f"burst j={j} close")
            scenarios += 1

        # Same burst delivered byte-wise after the prefix.
        p = CsvStreamParser()
        p.feed(stream[: starts[j]])
        got = []
        for b in stream[starts[j] : quote_abs + 1]:
            got.extend(p.feed(bytes([b])))
        assert_equal(got, [expected[j]], f"byte-wise burst j={j}")
        p.feed(stream[quote_abs + 1 :])
        assert_equal(p.close(), [], f"byte-wise burst j={j} close")
        scenarios += 1
    return f"{scenarios} tail/opening-quote burst scenarios"


def test_inside_field_never_publishes() -> str:
    """显式探针：停在字段内部（含双写引号的第一半、半个 UTF-8 字符）不出样本。"""
    stream, expected, maturities, parts = build_stream(SEED_PUBLIC)
    probes = 0

    for j, (raw, events) in enumerate(parts):
        record = events[0]  # fixture segment events == [the row field array]
        assert record == expected[j]
        base = sum(len(r) for r, _ in parts[:j])
        # Walk every offset inside this row up to its terminating CRLF.
        for off in range(len(raw) - 2):  # exclude the final CRLF bytes
            cut = base + off + 1
            p = CsvStreamParser()
            got = p.feed(stream[:cut])
            assert_equal(got, expected[:j], f"row {j} interior offset {off}")
            probes += 1
        # The row completes when its CRLF arrives in one final chunk; the
        # prefix already contains all earlier rows.
        p = CsvStreamParser()
        got = p.feed(stream[: base + len(raw) - 2]) + p.feed(raw[-2:])
        assert_equal(got, expected[: j + 1], f"row {j} completes via final CRLF chunk")
        assert_equal(got[-1], record, f"row {j} final record value")
        probes += 1

    # Split a multibyte character (🌿 = f0 9f 8c bf) across every possible
    # boundary inside the emoji-bearing rows and pause there.
    emoji = "🌿".encode("utf-8")
    assert emoji == b"\xf0\x9f\x8c\xbf"
    data = b'2,"\xf0\x9f\x8c\xbf<&",\x27q\x27\r\n'
    # Use a known-good full record with the emoji plus tricky quotes.
    full = b'0,"\xe8\x93\x9d\n\xe5\x85\x89\r\nCaf\xc3\xa9' + emoji + b'","a,""b"""\r\n'
    wanted = ["0", "蓝\n光\r\nCafé🌿", 'a,"b"']
    assert_equal(parse_records(full), [wanted], "hand-built multiline unicode record")
    for i in range(1, len(full)):
        p = CsvStreamParser()
        first = p.feed(full[:i])
        assert_equal(first, [], f"hand record prefix at split {i} must not publish")
        second = p.feed(full[i:])
        assert_equal(second, [wanted], f"hand record split at {i}")
        probes += 1
    return f"{probes} interior-pause / split-character probes"


def test_eof_and_dialect_edge_cases() -> str:
    """CRLF/LF/CR 终止、无尾换行、截断引号字段、空字段与宽容拼接。"""
    cases = [
        (b'0,"a,b"\r\n', [["0", "a,b"]]),
        (b'1,"x""y",z\r\n', [["1", 'x"y', "z"]]),
        (b'2,"line1\nline2\r\nline3"\r\n', [["2", "line1\nline2\r\nline3"]]),
        (b'"a","b"\r\n', [["a", "b"]]),
        (b"a\nb\n", [["a"], ["b"]]),
        # A trailing bare CR is ambiguous with the first half of CRLF until
        # the next byte or close(); the table below checks that split.
        (b"a\rb\rc", [["a"], ["b"]]),  # final c is still an open field
        (b"\r\n", [[]]),
        (b"a,\r\n", [["a", ""]]),
        (b",\r\n", [["", ""]]),
        (b",", []),  # completed only at close: see close checks below
        (b"a,b,c", []),
        (b'"a","b"', []),
        (b'"a"x,b\r\n', [["ax", "b"]]),
        (b'"a" x,b\r\n', [["a x", "b"]]),
        (b'a"b,c\r\n', [['a"b', "c"]]),
        (b'""""\r\n', [['"']]),
        (b'""\r\n', [[""]]),
    ]
    for data, want_feed in cases:
        p = CsvStreamParser()
        got = p.feed(data)
        assert_equal(got, want_feed, f"feed {data!r}")

    # Bare CR as the final byte of a chunk/stream: held until close() resolves
    # it as a lone terminator (and a following LF would instead make CRLF).
    p = CsvStreamParser()
    assert_equal(p.feed(b"a\rb\r"), [["a"]], "trailing CR holds last record")
    assert_equal(p.close(), [["b"]], "close resolves trailing CR as terminator")
    p = CsvStreamParser()
    assert_equal(p.feed(b"a\rb\r"), [["a"]])
    assert_equal(p.feed(b"\n"), [["b"]], "CR followed by LF completes CRLF row")
    assert_equal(p.close(), [])

    # EOF flush rules.
    assert_equal(parse_records(b"a,b,c"), [["a", "b", "c"]], "unterminated unquoted row flushes")
    p = CsvStreamParser()
    assert_equal(p.feed(b'"a","b"'), [])
    assert_equal(p.close(), [["a", "b"]], "closed quoted row without CRLF flushes")
    p = CsvStreamParser()
    assert_equal(p.feed(b"a,"), [])
    assert_equal(p.close(), [["a", ""]], "trailing delimiter yields empty field")
    p = CsvStreamParser()
    assert_equal(p.feed(b'0,"abc'), [])
    assert_equal(p.close(), [], "truncated open quoted field is never published")
    p = CsvStreamParser()
    assert_equal(p.feed(b'0,"abc""'), [])
    assert_equal(p.close(), [], "unresolved doubled-quote escape stays open")
    p = CsvStreamParser()
    assert_equal(p.feed(b'0,"\xe8\x93\x9d'), [])  # split 蓝 mid-UTF-8
    assert_equal(p.close(), [], "truncated multibyte quoted field held")

    # CR/LF split across calls, then completion.
    p = CsvStreamParser()
    assert_equal(p.feed(b'x,"y"\r'), [])
    assert_equal(p.feed(b"\n"), [["x", "y"]])
    assert_equal(p.close(), [])

    # bytes-like inputs and empty chunks.
    p = CsvStreamParser()
    assert_equal(p.feed(b""), [])
    assert_equal(p.feed(bytearray(b'z,"q"\r\n')), [["z", "q"]])
    assert_equal(p.feed(memoryview(b'w,"r"\r\n')), [["w", "r"]])
    return f"{len(cases)} wire cases + EOF/split/bytes-like checks"


def test_random_generated_csv_property() -> str:
    """随机行（逗号/引号/CRLF/LF/非ASCII/空字段）经所有切分后等于原行数组。"""
    alphabet_parts = [
        "a", "z", "0", "9", ",", '"', "\n", "\r\n", "\r",
        "蓝", "光", "Café", "🌿<&", '引号"', " ", "\t",
        "x,y", 'q"q', "多行\n字段", "尾\r\n部",
    ]
    total_rows = 0
    for seed in range(40):
        rng = random.Random(9000 + seed)
        rows = []
        for _ in range(rng.randrange(8, 25)):
            nfields = rng.randrange(1, 6)
            row = []
            for _ in range(nfields):
                if rng.random() < 0.35:
                    # Build a field from 1..4 tricky fragments.
                    row.append("".join(rng.choice(alphabet_parts)
                                       for _ in range(rng.randrange(1, 5))))
                else:
                    row.append(rng.choice(["", "plain", "ok123", "中文", "é"]))
            rows.append(row)

        buf = io.StringIO(newline="")
        writer = csv.writer(buf)
        for row in rows:
            writer.writerow(row)
        data = buf.getvalue().encode("utf-8")

        assert_equal(parse_records(data), rows, f"generated seed {seed} one-shot")
        _, got_byte = feed_all(byte_chunks(data))
        assert_equal(got_byte, rows, f"generated seed {seed} byte-wise")
        for trial in range(6):
            chunks = random_chunks(data, random.Random(seed * 131 + trial))
            _, got = feed_all(chunks)
            assert_equal(got, rows, f"generated seed {seed} random {trial}")

        # Independent stdlib oracle on the complete stream.
        std = list(csv.reader(io.StringIO(data.decode("utf-8"), newline="")))
        assert_equal(std, rows, f"generated seed {seed} csv.reader oracle")
        total_rows += len(rows)
    return f"40 generated streams, {total_rows} random rows"


def test_scale_and_resource_readings() -> str:
    """较大规模重复流与超大单字段：结果正确、状态不随流累积、记录资源读数。"""
    stream13, expected13, _, _ = build_stream(SEED_PUBLIC)
    reps = 2000
    big_stream = stream13 * reps
    big_expected = expected13 * reps

    tracemalloc.start()
    t0 = time.perf_counter()
    rng = random.Random(20261211)
    parser = CsvStreamParser()
    got: list[list[str]] = []
    for chunk in random_chunks(big_stream, rng):
        got.extend(parser.feed(chunk))
    got.extend(parser.close())
    elapsed_bulk = time.perf_counter() - t0
    _, peak_bulk = tracemalloc.get_traced_memory()
    tracemalloc.stop()

    assert_equal(got, big_expected, "2000 repeated seed-13 waves")
    assert parser.records_emitted == 12 * reps
    assert len(parser._fields) == 0 and len(parser._cur) == 0
    assert peak_bulk < 64 * 1024 * 1024, f"peak {peak_bulk} too large"

    # One very large quoted field with every tricky character class.
    giant = ("蓝\n光,\"q\"\r\n🌿" * 20000)  # ~? chars, >100 KiB UTF-8
    row = ["big-id", giant, 'a,"b"']
    buf = io.StringIO(newline="")
    csv.writer(buf).writerow(row)
    giant_bytes = buf.getvalue().encode("utf-8")

    tracemalloc.start()
    t0 = time.perf_counter()
    p = CsvStreamParser()
    giant_got = []
    for b in giant_bytes:  # strictest chunking: one byte per feed
        giant_got.extend(p.feed(bytes([b])))
    giant_got.extend(p.close())
    elapsed_giant_byte = time.perf_counter() - t0
    _, peak_giant = tracemalloc.get_traced_memory()
    tracemalloc.stop()

    assert_equal(giant_got, [row], "giant tricky field byte-wise")
    assert p.records_emitted == 1 and not p._cur and not p._fields

    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    rss_kib = rss / 1024 if sys.platform == "darwin" else float(rss)
    readings = {
        "python": sys.version.split()[0],
        "platform": sys.platform,
        "interpreter": sys.executable,
        "seed13_stream_bytes": len(stream13),
        "scale_stream_bytes": len(big_stream),
        "scale_records": len(big_expected),
        "scale_random_chunk_seconds": round(elapsed_bulk, 3),
        "scale_tracemalloc_peak_kib": round(peak_bulk / 1024, 1),
        "giant_wire_bytes": len(giant_bytes),
        "giant_field_chars": len(giant),
        "giant_bytewise_seconds": round(elapsed_giant_byte, 3),
        "giant_tracemalloc_peak_kib": round(peak_giant / 1024, 1),
        "max_rss_mib": round(rss_kib / 1024, 1),
    }
    _RESOURCE_READINGS.update(readings)
    return (
        f"{len(big_stream)} bytes / {len(big_expected)} records in {elapsed_bulk:.2f}s; "
        f"giant {len(giant_bytes)}B field byte-wise in {elapsed_giant_byte:.2f}s; "
        f"peak RSS {readings['max_rss_mib']} MiB"
    )


def test_cli_jsonl() -> str:
    """``python solution.py`` over stdin emits one JSON field-array per line."""
    stream, expected, _, _ = build_stream(SEED_PUBLIC)
    proc = subprocess.run(
        [sys.executable, os.path.join(HERE, "solution.py")],
        input=stream,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=60,
    )
    assert proc.returncode == 0, f"CLI exit {proc.returncode}: {proc.stderr.decode()}"
    lines = proc.stdout.decode("utf-8").splitlines()
    assert len(lines) == len(expected), f"CLI lines {len(lines)} != {len(expected)}"
    for i, (line, want) in enumerate(zip(lines, expected)):
        assert_equal(json.loads(line), want, f"CLI line {i}")
    return f"{len(lines)} JSONL records via stdin CLI"


_RESOURCE_READINGS: dict[str, Any] = {}


def run_check(name: str, fn: Callable[[], str]) -> None:
    """Run one check, record its result and wall time, print the verdict."""
    t0 = time.perf_counter()
    try:
        detail = fn() or ""
        ok, err = True, ""
    except AssertionError as exc:
        detail, ok, err = "", False, f"AssertionError: {exc}"
    except Exception as exc:  # noqa: BLE001 - report any failure, keep going
        detail, ok, err = "", False, f"{type(exc).__name__}: {exc}"
    elapsed = time.perf_counter() - t0
    _RESULTS.append({"name": name, "ok": ok, "detail": detail, "error": err,
                     "elapsed_s": round(elapsed, 4)})
    if ok:
        print(f"[PASS] {name}" + (f" -- {detail}" if detail else ""))
    else:
        print(f"[FAIL] {name} -- {err}")


def main() -> int:
    print(f"python {sys.version.split()[0]}  interpreter={sys.executable}")
    print(f"cwd={os.getcwd()}  here={HERE}")
    print("AI-023 streaming CSV maturity contract checks\n")

    checks: list[tuple[str, Callable[[], str]]] = [
        ("public sample contract (48-byte head / first event / 12 total)",
         test_public_sample_contract),
        ("fixture segment events across 81 seeds",
         test_fixture_segment_events_many_seeds),
        ("arbitrary chunkings (whole/byte/fixed/random/merged)",
         test_chunkings),
        ("exhaustive pause offsets: zero under/over publication",
         test_exhaustive_pause_offsets),
        ("incremental random chunk-walk invariant after every arrival",
         test_incremental_chunk_fuzz),
        ("CR/LF and quote split boundaries",
         test_crlf_quote_split_points),
        ("burst: previous tail + next opening quote",
         test_burst_tail_plus_next_open_quote),
        ("interior-field pauses never publish",
         test_inside_field_never_publishes),
        ("EOF and CSV dialect edge cases",
         test_eof_and_dialect_edge_cases),
        ("random generated CSV property vs original rows + csv.reader",
         test_random_generated_csv_property),
        ("scale and resource readings",
         test_scale_and_resource_readings),
        ("CLI JSONL smoke",
         test_cli_jsonl),
    ]

    t_start = time.perf_counter()
    for name, fn in checks:
        run_check(name, fn)
    total_elapsed = time.perf_counter() - t_start

    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    rss_kib = rss / 1024 if sys.platform == "darwin" else float(rss)
    print("\n-- environment / resource readings -----------------------")
    print(json.dumps(_RESOURCE_READINGS, ensure_ascii=False, indent=2))
    print(f"check suite wall time: {total_elapsed:.2f}s; peak RSS: {rss_kib/1024:.1f} MiB")

    failed = [r for r in _RESULTS if not r["ok"]]
    summary = {
        "task": "AI-023 含真实换行的CSV标签何时成为一条样本",
        "python": sys.version.split()[0],
        "executable": sys.executable,
        "platform": sys.platform,
        "cwd": os.getcwd(),
        "total_checks": len(_RESULTS),
        "passed": len(_RESULTS) - len(failed),
        "failed": len(failed),
        "wall_seconds": round(total_elapsed, 3),
        "peak_rss_mib": round(rss_kib / 1024, 1),
        "resource_readings": _RESOURCE_READINGS,
        "results": _RESULTS,
    }
    report_path = os.path.join(HERE, "test_results.json")
    with open(report_path, "w", encoding="utf-8") as handle:
        json.dump(summary, handle, ensure_ascii=False, indent=2)
    print(f"\nreport written: {report_path}")
    print(f"{len(_RESULTS) - len(failed)}/{len(_RESULTS)} checks passed")
    if failed:
        for r in failed:
            print(f"  FAILED {r['name']}: {r['error']}")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
