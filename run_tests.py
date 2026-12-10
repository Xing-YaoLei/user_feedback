"""Local test entry point for AI-017 (newline-delimited JSON stream).

Run with the task interpreter:

    /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python run_tests.py

Every test uses only the standard library.  Tests marked "perf" print
resource readings (wall time, CPU time, peak traced memory) and only assert
loose sanity bounds so that they do not become flaky on a busy machine.
"""

from __future__ import annotations

import json
import os
import random
import sys
import threading
import time
import tracemalloc
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import fixture as fixture_module          # noqa: E402  (provided fixture)
from stream_parser import JSONLineStream, parse, parse_bytes  # noqa: E402

SAMPLE_PREFIX_HEX = (
    "7b2276223a22e8939d5c6ee5858934323433227d0a"
    "7b2276223a22436166c3a934373633227d0d0a"
    "7b2276223a217d0a"
)

PARTS = fixture_module.fixture(13)
STREAM_BYTES = b"".join(raw for raw, _ in PARTS)
EXPECTED = [event for _, events in PARTS for event in events]
# Byte offset at which each part starts; parts[i]'s raw ends at STARTS[i] + len.
STARTS = []
_acc = 0
for _raw, _ in PARTS:
    STARTS.append(_acc)
    _acc += len(_raw)


def flatten(events):
    return [list(e) for e in events]


def collect(chunks, key="v"):
    return flatten(parse(chunks, key=key))


class FixtureContractTests(unittest.TestCase):
    """The sample published with the task must hold exactly."""

    def test_sample_prefix_hex(self):
        self.assertEqual(STREAM_BYTES[:48].hex(), SAMPLE_PREFIX_HEX)

    def test_first_event_and_total(self):
        self.assertEqual(EXPECTED[0], ["value", 0, "蓝\n光4243"])
        self.assertEqual(len(EXPECTED), 19)

    def test_fixture_offsets_are_byte_offsets(self):
        # Each record's offset is the cumulative *byte* length of its
        # predecessors, while the character count is strictly smaller
        # wherever the record holds multibyte text.
        char_total = 0
        for (raw, events), start in zip(PARTS, STARTS):
            if events:
                self.assertEqual(events[0][1], start)
                if events[0][0] == "value":
                    self.assertEqual(events[0][2], json.loads(raw.rstrip(b"\r\n"))["v"])
                self.assertEqual(events[0][1], len(STREAM_BYTES[:start]))
            for raw_event in events:
                self.assertIn(raw_event[0], ("value", "error"))
            char_total += len(raw.decode("utf-8"))
        self.assertLess(char_total, len(STREAM_BYTES))

    def test_chinese_byte_vs_char_offsets_differ(self):
        # 蓝 is 3 bytes / 1 char, so a char-offset implementation would drift.
        second = EXPECTED[1]
        self.assertEqual(second, ["value", 21, "Café4763"])
        self.assertEqual(STARTS[1], 21)
        chars = len(PARTS[0][0].decode("utf-8"))
        self.assertNotEqual(chars, len(PARTS[0][0]))
        self.assertEqual(len(PARTS[0][0]) - chars, 4)  # 蓝 and 光 are 3 bytes / 1 char each

    def test_blank_line_has_no_event(self):
        self.assertEqual(PARTS[-1], (b" \t\n", []))
        self.assertEqual(len(EXPECTED), len([e for _, ev in PARTS for e in ev]))


class ChunkingEquivalenceTests(unittest.TestCase):
    """Any chunking of the same bytes must yield identical events."""

    def test_single_chunk(self):
        self.assertEqual(collect([STREAM_BYTES]), EXPECTED)

    def test_one_byte_chunks(self):
        self.assertEqual(collect(STREAM_BYTES[i:i + 1] for i in range(len(STREAM_BYTES))), EXPECTED)

    def test_parse_bytes_fixed_sizes(self):
        for size in (1, 2, 3, 5, 7, 8, 13, 64, 4096):
            with self.subTest(size=size):
                self.assertEqual(flatten(parse_bytes(STREAM_BYTES, chunk_size=size)), EXPECTED)

    def test_random_chunkings(self):
        rng = random.Random(20261211)
        for trial in range(200):
            chunks, i = [], 0
            while i < len(STREAM_BYTES):
                n = rng.randrange(1, 12)
                chunks.append(STREAM_BYTES[i:i + n])
                i += n
            with self.subTest(trial=trial):
                self.assertEqual(collect(chunks), EXPECTED)

    def test_splits_at_every_boundary(self):
        for cut in range(len(STREAM_BYTES) + 1):
            with self.subTest(cut=cut):
                self.assertEqual(collect([STREAM_BYTES[:cut], STREAM_BYTES[cut:]]), EXPECTED)

    def test_crlf_split_between_cr_and_lf(self):
        for start in STARTS:
            window = STREAM_BYTES[start:start + 64]
            k = window.find(b"\r\n")
            if k < 0:
                continue
            cut = start + k + 1  # between CR and LF
            self.assertEqual(collect([STREAM_BYTES[:cut], STREAM_BYTES[cut:]]), EXPECTED)

    def test_empty_chunks_are_harmless(self):
        self.assertEqual(collect([b"", STREAM_BYTES[:10], b"", STREAM_BYTES[10:], b""]), EXPECTED)

    def test_memoryview_and_bytearray_accepted(self):
        self.assertEqual(collect([memoryview(STREAM_BYTES[:20]), bytearray(STREAM_BYTES[20:])]),
                         EXPECTED)

    def test_str_chunk_rejected(self):
        stream = JSONLineStream()
        with self.assertRaises(TypeError):
            stream.feed("text")


class MaturityTests(unittest.TestCase):
    """A line's result becomes readable at its terminating newline."""

    def test_each_line_matures_at_its_own_terminator(self):
        stream = JSONLineStream()
        seen = []
        for (raw, events), start in zip(PARTS, STARTS):
            stream.feed(raw)                               # nothing closed yet
            # The pull API must expose exactly the matured events without any
            # further input and without close().
            self.assertEqual(flatten(stream.read_events()), events)
            self.assertEqual(stream.bytes_received, start + len(raw))
            seen.extend(events)
            if events:
                self.assertEqual(events[0][1], start)
        self.assertEqual(seen, EXPECTED)
        self.assertFalse(stream.closed)
        self.assertEqual(stream.read_events(), [])

    def test_partial_line_yields_nothing(self):
        stream = JSONLineStream()
        first = PARTS[0][0]
        self.assertEqual(flatten(stream.feed(first[:-1])), [])       # newline withheld
        self.assertEqual(stream.read_events(), [])
        self.assertEqual(flatten(stream.feed(first[-1:])), PARTS[0][1])

    def test_multibyte_char_split(self):
        # Cut inside 蓝's 3-byte UTF-8 sequence, and inside the final newline run.
        raw = PARTS[0][0]
        cut = raw.index("蓝".encode()) + 1
        stream = JSONLineStream()
        self.assertEqual(flatten(stream.feed(raw[:cut])), [])
        self.assertEqual(flatten(stream.feed(raw[cut:-1])), [])
        self.assertEqual(flatten(stream.feed(b"\n")), [["value", 0, "蓝\n光4243"]])

    def test_error_does_not_hold_back_next_line(self):
        stream = JSONLineStream()
        seen = []
        for raw, _events in PARTS:
            seen.extend(stream.feed(raw))
        error_positions = [i for i, e in enumerate(seen) if e[0] == "error"]
        self.assertEqual(len(error_positions), 4)
        for i in error_positions:
            error = seen[i]
            raw = PARTS[STARTS.index(error[1])][0]
            self.assertTrue(raw.startswith(b'{"v":!}'))
            following = seen[i + 1]
            self.assertEqual(following[1], error[1] + len(raw))
            self.assertEqual(following[0], "value")

    def test_blank_lines_produce_no_events(self):
        stream = JSONLineStream()
        prefix = b"\n\r\n \t\n  \r\n"
        self.assertEqual(flatten(stream.feed(prefix)), [])
        self.assertEqual(flatten(stream.feed(b'{"v":1}\n')), [["value", len(prefix), 1]])

    def test_close_flushes_final_unterminated_line(self):
        stream = JSONLineStream()
        self.assertEqual(flatten(stream.feed(b'{"v":"x"}')), [])
        self.assertEqual(flatten(stream.close()), [["value", 0, "x"]])
        self.assertEqual(stream.close(), [])
        self.assertTrue(stream.closed)
        with self.assertRaises(ValueError):
            stream.feed(b"")


class IndependentDeadlineTests(unittest.TestCase):
    """While input stays open and the producer pauses, all matured events are
    readable and nothing extra appears."""

    def test_pause_after_complete_lines(self):
        stream = JSONLineStream()
        prefix_parts = PARTS[:6]
        prefix_bytes = b"".join(r for r, _ in prefix_parts)
        expected_so_far = [e for _, ev in prefix_parts for e in ev]
        stream.feed(prefix_bytes)                       # pull convention here
        self.assertEqual(flatten(stream.read_events()), expected_so_far)
        self.assertEqual(len(expected_so_far), 6)       # parts 0..5, incl. 1 error
        self.assertEqual(stream.read_events(), [])      # already delivered

        # Upstream stalls with the input still open: a reader asking again must
        # get zero under-issued / zero extra events, not a speculative one.
        start = time.monotonic()
        got = stream.wait_events(0.25)
        elapsed = time.monotonic() - start
        self.assertEqual(got, [])
        self.assertGreaterEqual(elapsed, 0.20)          # it really waited
        self.assertLess(elapsed, 2.0)
        self.assertEqual(stream.bytes_received, len(prefix_bytes))
        self.assertFalse(stream.closed)

        # A half-delivered record must stay silent until its newline lands.
        stream.feed(PARTS[6][0][:-1])
        self.assertEqual(stream.wait_events(0.1), [])
        stream.feed(b"\n")
        self.assertEqual(flatten(stream.read_events()), PARTS[6][1])
        self.assertFalse(stream.closed)

    def test_consumer_thread_reads_without_close(self):
        stream = JSONLineStream()
        received = []
        errors = []
        stop = threading.Event()

        def consumer():
            try:
                while not stop.is_set():
                    batch = stream.wait_events(0.02)
                    received.extend(batch)
                    if len(received) >= len(EXPECTED):
                        return
            except BaseException as exc:  # pragma: no cover - surfaced below
                errors.append(exc)

        thread = threading.Thread(target=consumer)
        thread.start()
        # Producer pauses mid-line between every record, badly splitting bytes.
        for raw, _events in PARTS:
            stream.feed(raw[:1])
            time.sleep(0.001)
            stream.feed(raw[1:])
            time.sleep(0.001)
        # Consumer must already hold everything without us closing the input.
        deadline = time.monotonic() + 2.0
        while len(received) < len(EXPECTED) and time.monotonic() < deadline:
            time.sleep(0.005)
        self.assertEqual(received, EXPECTED)
        self.assertFalse(stream.closed)

        stop.set()
        stream.close()
        thread.join(timeout=2.0)
        self.assertFalse(thread.is_alive())
        self.assertEqual(errors, [])
        self.assertEqual(stream.read_events(), [])

    def test_blocked_reader_wakes_on_next_line(self):
        stream = JSONLineStream()
        got = []
        ready = threading.Event()

        def reader():
            ready.set()
            got.extend(stream.wait_events(5.0))

        thread = threading.Thread(target=reader)
        thread.start()
        ready.wait(1.0)
        time.sleep(0.05)
        stream.feed(PARTS[0][0])
        thread.join(timeout=2.0)
        self.assertFalse(thread.is_alive())
        self.assertEqual(got, PARTS[0][1])
        self.assertFalse(stream.closed)


class ReferenceEquivalenceTests(unittest.TestCase):
    """Differential test against a naive whole-input implementation."""

    @staticmethod
    def reference(data: bytes):
        events, offset = [], 0
        for raw in data.split(b"\n"):
            if not raw.strip(b" \t\r\n"):
                offset += len(raw) + 1
                continue
            body = raw[:-1] if raw.endswith(b"\r") else raw
            try:
                record = json.loads(body.decode("utf-8"))
                if isinstance(record, dict) and "v" in record:
                    events.append(["value", offset, record["v"]])
                else:
                    events.append(["error", offset])
            except ValueError:
                events.append(["error", offset])
            offset += len(raw) + 1
        return events

    def test_random_streams(self):
        rng = random.Random(424242)
        alphabet = [
            b'{"v":"ok"}', b'{"v":"Caf\xc3\xa9"}', b'{"v":!}', b"", b"  \t",
            b'{"v":"\xe8\x93\x9d\\n\xe5\x85\x89"}', b'{"v":"\xf0\x9f\x8c\xbf"}',
            b'{"x":1}', b'{"v":', b"not json", b'{"v":"\xff"}', b'{"v":"\xe8\x93"}',
            b"\t", b" ",
        ]
        for trial in range(80):
            n = rng.randrange(1, 12)
            data = b""
            for _ in range(n):
                data += rng.choice(alphabet) + (b"\r\n" if rng.random() < 0.4 else b"\n")
            if rng.random() < 0.5:
                data = data.rstrip(b"\r\n")  # exercise unterminated tail
            chunks, i = [], 0
            while i < len(data):
                step = rng.randrange(1, 6)
                chunks.append(data[i:i + step])
                i += step
            with self.subTest(trial=trial, data=data):
                self.assertEqual(collect(chunks), self.reference(data))

    def test_unterminated_tail_at_close(self):
        data = b'{"v":1}\n{"v":2}\n{"v":3}'
        self.assertEqual(collect([data]), self.reference(data))
        self.assertEqual(collect([data]), [["value", 0, 1], ["value", 8, 2], ["value", 16, 3]])

    def test_invalid_utf8_is_error(self):
        stream = JSONLineStream()
        self.assertEqual(flatten(stream.feed(b'{"v":"\xff\xfe"}\n')), [["error", 0]])
        self.assertEqual(flatten(stream.feed(b'{"v":1}\n')), [["value", 11, 1]])

    def test_missing_key_is_error(self):
        stream = JSONLineStream()
        self.assertEqual(flatten(stream.feed(b'{"x":1}\n{"v":2}\n')), [["error", 0], ["value", 8, 2]])

    def test_alternate_key(self):
        self.assertEqual(collect([b'{"name":"a"}\n'], key="name"), [["value", 0, "a"]])


class ThroughputResourceTests(unittest.TestCase):
    """Informational resource readings plus loose sanity bounds."""

    def test_throughput_and_memory(self):
        records = []
        for i in range(40000):
            value = ["蓝\n光", "Café", "🌿<&", '引号"'][i % 4] + str(i % 10000)
            records.append(json.dumps({"v": value}, ensure_ascii=False, separators=(",", ":")).encode())
            records[-1] += b"\r\n" if i % 2 else b"\n"
        data = b"".join(records)

        tracemalloc.start()
        t0 = time.perf_counter()
        c0 = time.process_time()
        stream = JSONLineStream()
        count = 0
        i = 0
        step = 997  # deliberately misaligned with every record boundary
        while i < len(data):
            count += len(stream.feed(data[i:i + step]))
            i += step
        count += len(stream.close())
        wall = time.perf_counter() - t0
        cpu = time.process_time() - c0
        _current, peak = tracemalloc.get_traced_memory()
        tracemalloc.stop()

        print(
            "\n[perf] bytes=%d records=%d events=%d chunks=%d wall=%.3fs cpu=%.3fs "
            "peak_traced=%.2fMiB throughput=%.2fMiB/s"
            % (len(data), len(records), count, (len(data) + step - 1) // step,
               wall, cpu, peak / (1024 * 1024), len(data) / (1024 * 1024) / max(wall, 1e-9))
        )
        self.assertEqual(count, len(records))
        self.assertLess(wall, 30.0)
        self.assertLess(peak, 64 * 1024 * 1024)

    def test_memory_stays_flat_with_a_long_stream(self):
        stream = JSONLineStream()
        tracemalloc.start()
        line = b'{"v":"' + ("蓝".encode() * 300) + b'"}\n'
        for _ in range(2000):
            stream.feed(line[:-1])
            stream.feed(b"\n")
            stream.read_events()  # drain: the parser must not retain records
        _current, peak = tracemalloc.get_traced_memory()
        tracemalloc.stop()
        print("\n[perf] flat-memory peak_traced=%.2fKiB after 2000 records" % (peak / 1024))
        self.assertLess(peak, 8 * 1024 * 1024)


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    print("python:", sys.version.split()[0], "| executable:", sys.executable)
    print("fixture seed=13 parts=%d bytes=%d events=%d"
          % (len(PARTS), len(STREAM_BYTES), len(EXPECTED)))
    print("stream sha256-ish check: first48=%s" % STREAM_BYTES[:48].hex())
    return unittest.main(argv=[sys.argv[0]] + argv, exit=True)


if __name__ == "__main__":
    main()
