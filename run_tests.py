#!/usr/bin/env python3
"""Local test entry point for AI-20261211-P18 sparse-column stream decoding.

Run with the task's Python 3.11 interpreter (standard library only), from this
directory::

    /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro291-350-20261212/runtime/bin/python run_tests.py

Coverage:

* the bundled sample (``P18.py`` defaults: 126 bytes / 85 events) and several
  other (records, seed) draws, compared event-for-event;
* byte-prefix streaming: after k bytes exactly the events whose reported offset
  is <= k are readable, in order, with no duplicates or retractions;
* empty feeds never change the result, and the whole wire in one chunk returns
  every completion point in order;
* arbitrary chunkings (1 byte, every size up to len(wire), random splits) give
  the identical timed event list;
* hand-built edge cases: all-empty column, all-empty column with nonzero
  padding bits (must not eat the next column), leading empty rows, trailing
  empty rows, zero rows, 255 rows, value 0 and multi-byte varint boundaries;
* an independent ground-truth encoder built from row flags and values (not from
  parsing the bitmap) so padding and column alignment are cross-checked;
* a randomized fuzz loop over generated columns.

Resource readings (wall time, tracemalloc peak) are printed; decoding is
single-threaded and no timers are started.
"""

import base64
import json
import os
import random
import subprocess
import sys
import time
import tracemalloc

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import solution  # noqa: E402  (local module, path set above)

P18_PATH = os.path.join(HERE, "P18.py")
PYTHON = sys.executable

FAILURES = []
CHECKS = 0


def check(condition, message):
    global CHECKS
    CHECKS += 1
    if not condition:
        FAILURES.append(message)


def check_equal(actual, expected, label):
    global CHECKS
    CHECKS += 1
    if actual != expected:
        if isinstance(actual, list) and isinstance(expected, list):
            detail = "lengths %d vs %d" % (len(actual), len(expected))
            for i, (a, b) in enumerate(zip(actual, expected)):
                if a != b:
                    detail += "; first diff at %d: %r vs %r" % (i, a, b)
                    break
        else:
            detail = "%r vs %r" % (actual, expected)
        FAILURES.append("%s: %s" % (label, detail))


# --------------------------------------------------------------- reference


def varint(value):
    out = bytearray()
    while value >= 0x80:
        out.append((value & 0x7F) | 0x80)
        value >>= 7
    out.append(value)
    return bytes(out)


def build_column(flags, values, pad_ones=False):
    """Encode one column from row flags; return (bytes, expected timed events).

    Expected events are derived from ``flags``/``values`` directly, never by
    parsing the bitmap, so this is an independent ground truth.
    """
    rows = len(flags)
    wire = bytearray([rows])
    bitmap = bytearray((rows + 7) // 8)
    for row, use in enumerate(flags):
        if use:
            bitmap[row >> 3] |= 1 << (row & 7)
    if pad_ones:
        # Bits past the row count are not rows; setting them must be harmless.
        for bit in range(rows, len(bitmap) * 8):
            bitmap[bit >> 3] |= 1 << (bit & 7)
    wire += bitmap
    offset = len(wire)
    events = []
    valid_rows = [row for row, use in enumerate(flags) if use]
    first = valid_rows[0] if valid_rows else rows
    for row in range(first):
        events.append((offset, ["cell", row, None]))
    for k, row in enumerate(valid_rows):
        wire += varint(values[k])
        offset = len(wire)
        events.append((offset, ["cell", row, values[k]]))
        nxt = valid_rows[k + 1] if k + 1 < len(valid_rows) else rows
        for empty in range(row + 1, nxt):
            events.append((offset, ["cell", empty, None]))
    return bytes(wire), events


def build_stream(columns, pad_ones=False):
    wire = bytearray()
    events = []
    base = 0
    for flags, values in columns:
        chunk, column_events = build_column(flags, values, pad_ones=pad_ones)
        wire += chunk
        events.extend((base + off, ev) for off, ev in column_events)
        base += len(chunk)
    return bytes(wire), events


# ------------------------------------------------------------------ tests


def run_p18(records, seed):
    result = subprocess.run(
        [PYTHON, P18_PATH, str(records), str(seed)],
        capture_output=True,
        text=True,
        check=True,
    )
    payload = json.loads(result.stdout)
    return base64.b64decode(payload["wire_base64"]), payload["events"]


def as_pairs(events):
    return [[offset, event] for offset, event in events]


def test_sample():
    wire, expected = run_p18(4, 17)
    check_equal(len(wire), 126, "sample byte count")
    check_equal(len(expected), 85, "sample event count")
    check_equal(as_pairs(solution.decode_timed(wire)), expected, "sample events")
    check_equal(
        solution.decode_events(wire),
        [event for _, event in expected],
        "sample plain events",
    )

    deeper = 0
    for records, seed in ((4, 17), (1, 0), (2, 3), (3, 5), (8, 11), (12, 29), (20, 1)):
        wire, expected = run_p18(records, seed)
        for chunk in (None, 1, 2, 3, 5, 7, 16):
            check_equal(
                as_pairs(solution.decode_timed(wire, chunk)),
                expected,
                "sample records=%d seed=%d chunk=%r" % (records, seed, chunk),
            )
        deeper += 1
    check(deeper >= 6, "multiple generator draws exercised")


def test_prefix_streaming():
    wire, expected = run_p18(4, 17)
    decoder = solution.SparseColumnDecoder()
    seen = []
    expected_pairs = [tuple(pair) for pair in expected]
    for k in range(len(wire) + 1):
        if k:
            batch = decoder.feed_timed(wire[k - 1 : k])
            check_equal(decoder.bytes_received, k, "bytes_received at prefix %d" % k)
            seen.extend(batch)
            # Idle input must not change anything.
            check_equal(decoder.feed_timed(b""), [], "empty feed at prefix %d" % k)
            check_equal(decoder.bytes_received, k, "empty feed keeps offset at %d" % k)
        available = [pair for pair in expected_pairs if pair[0] <= k][: len(seen)]
        check_equal(seen, available, "prefix %d visible events" % k)
        check(
            all(offset <= k for offset, _ in seen),
            "prefix %d: no event reported before its bytes arrived" % k,
        )
    check_equal(seen, expected_pairs, "prefix sweep ends with all events")
    check(decoder.at_boundary(), "decoder ends at a column boundary")
    check_equal(decoder.finish(), [], "finish on complete stream")

    # Same rule stated per feed: after each block, exactly the events whose
    # completion point lies inside that block are readable, in order, and a
    # block covering several completion points delivers all of them at once.
    for step in (2, 3, 4, 8, 16):
        decoder = solution.SparseColumnDecoder()
        emitted = []
        received = 0
        for start in range(0, len(wire), step):
            batch = decoder.feed_timed(wire[start : start + step])
            prev_received = received
            received += min(step, len(wire) - start)
            check_equal(decoder.bytes_received, received, "block received count step=%d" % step)
            batch_offsets = [offset for offset, _ in batch]
            check(
                all(prev_received < offset <= received for offset in batch_offsets),
                "step=%d: block returns only events completed by its own bytes" % step,
            )
            emitted.extend(batch)
            expected_now = [pair for pair in expected_pairs if pair[0] <= received]
            check_equal(emitted, expected_now,
                        "step=%d: all events completed so far are readable" % step)
        check_equal(emitted, expected_pairs, "step=%d: block sweep ends complete" % step)


def test_chunkings():
    wire, expected = run_p18(4, 17)
    rng = random.Random(1234)
    for _ in range(60):
        decoder = solution.SparseColumnDecoder()
        got = []
        pos = 0
        while pos < len(wire):
            step = rng.randrange(1, 9)
            got.extend(decoder.feed_timed(wire[pos : pos + step]))
            if rng.randrange(3) == 0:
                got.extend(decoder.feed_timed(b""))
            pos += step
        check_equal(as_pairs(got), expected, "random chunking matches")
    whole = solution.decode_timed(wire)
    check_equal(as_pairs(whole), expected, "single chunk returns every completion in order")
    offsets = [offset for offset, _ in whole]
    check_equal(offsets, sorted(offsets), "single chunk keeps events ordered by offset")


def test_edge_cases():
    # 1. All-empty column followed by a normal column: no shift.
    wire, expected = build_stream(
        [
            ([False, False, False, False, False], []),
            ([True, False, True, False, False, False], [11, 700]),
            ([False, False, False], []),
            ([False, True, False], [5]),
        ]
    )
    check_equal(as_pairs(solution.decode_timed(wire)), as_pairs_plain(expected), "all-empty/leading-edge stream")
    check_equal(as_pairs(solution.decode_timed(wire, 1)), as_pairs_plain(expected), "all-empty stream byte-wise")

    # 2. All-empty column whose padding bits are all 1: must not eat varints.
    wire, expected = build_stream(
        [
            ([False] * 5, []),
            ([True, False, False, False, False, False, False, True, False], [3, 9]),
        ],
        pad_ones=True,
    )
    check_equal(as_pairs(solution.decode_timed(wire)), as_pairs_plain(expected), "pad bits are not rows")
    decoded = solution.decode_events(wire)
    check_equal(
        decoded[:5], [["cell", r, None] for r in range(5)], "all-empty column rows"
    )
    check_equal(
        decoded[5:], [["cell", 0, 3], ["cell", 1, None], ["cell", 2, None],
                      ["cell", 3, None], ["cell", 4, None], ["cell", 5, None],
                      ["cell", 6, None], ["cell", 7, 9], ["cell", 8, None]],
        "column after padding keeps row numbers",
    )

    # 3. Leading empty rows: all readable when the bitmap completes.
    wire, expected = build_stream([([False, False, True, False], [42])])
    timed = as_pairs(solution.decode_timed(wire))
    check_equal(timed, as_pairs_plain(expected), "leading empty rows")
    check_equal([off for off, _ in timed], [2, 2, 3, 3], "leading empties share bitmap offset")

    # 4. Trailing empty rows attach to the last value's block.
    wire, expected = build_stream([([True, False, False, True, False, False, False], [1, 2])])
    timed = as_pairs(solution.decode_timed(wire))
    check_equal(timed, as_pairs_plain(expected), "trailing empty rows")
    check_equal([off for off, _ in timed][-1], len(wire), "trailing empties at stream end")

    # 5. Zero rows.
    wire, expected = build_stream([([], []), ([True], [0])])
    check_equal(as_pairs(solution.decode_timed(wire)), as_pairs_plain(expected), "zero-row column")

    # 6. 255 rows, only first and last valid; padding of the last byte set.
    flags = [False] * 255
    flags[0] = flags[254] = True
    wire, expected = build_stream([(flags, [0, 2 ** 28 + 5])], pad_ones=True)
    timed = as_pairs(solution.decode_timed(wire))
    check_equal(timed, as_pairs_plain(expected), "255-row column")
    check_equal(timed[0], [1 + 32 + 1, ["cell", 0, 0]], "255-row first event offset")
    check_equal(timed[-1], [len(wire), ["cell", 254, 2 ** 28 + 5]], "255-row last event")
    check_equal(len(solution.decode_events(wire)), 255, "255-row event count")

    # 7. Varint width boundaries.
    for value in (0, 1, 127, 128, 16383, 16384, 2 ** 21 - 1, 2 ** 21, 2 ** 35 + 7):
        wire, expected = build_stream([([True], [value])])
        check_equal(as_pairs(solution.decode_timed(wire)), as_pairs_plain(expected),
                    "varint boundary %d" % value)

    # 8. A trailing all-empty column after a full column.
    wire, expected = build_stream([([True, True], [7, 8]), ([False, False, False], [])])
    check_equal(solution.decode_events(wire)[-3:],
                [["cell", r, None] for r in range(3)], "trailing all-empty column")
    check_equal(as_pairs(solution.decode_timed(wire)), as_pairs_plain(expected), "trailing empty column stream")


def as_pairs_plain(pairs):
    return [[offset, event] for offset, event in pairs]


def test_fuzz():
    rng = random.Random(20261211)
    for case in range(200):
        columns = []
        for _ in range(rng.randrange(1, 5)):
            rows = rng.choice([0, 1, 2, 3, 5, 7, 8, 9, 16, 17, 31, 255])
            density = rng.choice([0.0, 0.05, 0.3, 0.6, 1.0])
            flags = [rng.random() < density for _ in range(rows)]
            values = [
                rng.choice([0, 1, 127, 128, rng.randrange(0, 1 << rng.randrange(1, 30))])
                for _ in range(sum(flags))
            ]
            columns.append((flags, values))
        pad = rng.random() < 0.5
        wire, expected = build_stream(columns, pad_ones=pad)
        expected_pairs = as_pairs_plain(expected)
        check_equal(as_pairs(solution.decode_timed(wire)), expected_pairs,
                    "fuzz case %d full" % case)
        step = rng.randrange(1, 6)
        check_equal(as_pairs(solution.decode_timed(wire, step)), expected_pairs,
                    "fuzz case %d chunk %d" % (case, step))
        if FAILURES:
            return  # keep output readable


def test_resources():
    # Larger generated stream, measured single-threaded.
    rng = random.Random(7)
    columns = []
    for _ in range(2000):
        rows = 64
        flags = [rng.randrange(3) > 0 for _ in range(rows)]
        values = [rng.randrange(0, 100000) for _ in range(sum(flags))]
        columns.append((flags, values))
    wire, expected = build_stream(columns)

    tracemalloc.start()
    start = time.perf_counter()
    got = solution.decode_timed(wire)
    elapsed = time.perf_counter() - start
    _, peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()

    check_equal(len(got), len(expected), "large stream event count")
    check_equal(as_pairs(got), as_pairs_plain(expected), "large stream events")
    print(
        "resources: %d bytes, %d events, %.3f s, tracemalloc peak %.1f KiB"
        % (len(wire), len(got), elapsed, peak / 1024.0)
    )
    check(elapsed < 10.0, "large stream decodes in reasonable time")


def main():
    tests = [
        test_sample,
        test_prefix_streaming,
        test_chunkings,
        test_edge_cases,
        test_fuzz,
        test_resources,
    ]
    for test in tests:
        before = len(FAILURES)
        test()
        status = "PASS" if len(FAILURES) == before else "FAIL"
        print("%-24s %s" % (test.__name__, status))

    print("\n%d checks, %d failure(s)" % (CHECKS, len(FAILURES)))
    for failure in FAILURES[:24]:
        print(" -", failure)
    return 1 if FAILURES else 0


if __name__ == "__main__":
    raise SystemExit(main())
