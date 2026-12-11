#!/usr/bin/env python3
"""Local test entry for AI-20261211-P10 (topic-annotation transcript decoder).

Run with the pinned interpreter, e.g.

    /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro291-350-20261212/runtime/bin/python \
        run_tests.py

The suite checks the decoder in solve.py against:

* the sample produced by the untouched baseline generator P10.py (seed 17,
  4 records: 124 wire bytes, 16 events);
* chunk-boundary invariance, including every single split point and splits
  that separate the final two bytes of each colour sequence and of each
  topic annotation;
* one-byte-at-a-time feeding;
* "idle does not drive output" (empty feeds change nothing);
* "an annotation is visible in the block that completes it";
* linear-time behaviour on long input.

Only the Python standard library is used.
"""

import base64
import json
import os
import subprocess
import sys
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.dont_write_bytecode = True
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import solve  # noqa: E402  (path set up above for isolated mode)

GENERATOR = os.path.join(HERE, "P10.py")


def run_generator(records=4, seed=17):
    """Run the shipped generator with this interpreter and return (wire, events)."""
    out = subprocess.run(
        [sys.executable, GENERATOR, str(records), str(seed)],
        check=True, stdout=subprocess.PIPE, cwd=HERE,
        env={**os.environ, "PYTHONHASHSEED": "0"},
    ).stdout
    obj = json.loads(out.decode("utf-8"))
    return base64.b64decode(obj["wire_base64"]), obj["events"]


def decode_full(wire):
    return solve.decode(wire)["events"]


class SampleTests(unittest.TestCase):
    def test_sample_shape_and_content(self):
        wire, expected = run_generator()
        self.assertEqual(len(wire), 124)
        self.assertEqual(len(expected), 16)
        self.assertEqual(decode_full(wire), expected)

    def test_sample_metadata(self):
        wire, _ = run_generator()
        result = solve.decode(wire)
        self.assertEqual(result["bytes"], len(wire))

    def test_question_json_matches_generator(self):
        with open(os.path.join(HERE, "question.json"), encoding="utf-8") as fh:
            spec = json.load(fh)
        sample = spec["随题样例"]
        wire, expected = run_generator()
        self.assertEqual(sample["样例字节数"], len(wire))
        self.assertEqual(sample["事件数"], len(expected))
        preview = sample["事件预览"]
        self.assertEqual(preview, [[n, ev] for n, ev in expected[: len(preview)]])


class ChunkInvarianceTests(unittest.TestCase):
    def test_every_single_split_point(self):
        wire, expected = run_generator(records=3, seed=5)
        for cut in range(len(wire) + 1):
            events = solve.decode(wire, chunks=[cut, len(wire) - cut])["events"]
            self.assertEqual(events, expected, f"split at byte {cut}")

    def test_bytewise(self):
        wire, expected = run_generator(records=3, seed=11)
        events = solve.decode(wire, bytewise=True)["events"]
        self.assertEqual(events, expected)

    def test_split_between_final_two_bytes_of_control_strings(self):
        wire, expected = run_generator(records=5, seed=23)
        cuts = set()
        i = 0
        while i < len(wire):
            if wire[i] == 0x1B and i + 1 < len(wire) and wire[i + 1] in (0x5B, 0x5D):
                # last two bytes of this control string: [end-2, end-1)
                if wire[i + 1] == 0x5B:      # CSI: ends on first 0x40..0x7E
                    j = i + 2
                    while j < len(wire) and not 0x40 <= wire[j] <= 0x7E:
                        j += 1
                    end = j + 1
                else:                        # OSC: ends on ESC backslash
                    j = wire.find(b"\x1b\\", i + 2)
                    end = j + 2 if j != -1 else len(wire)
                if end - i >= 2:
                    cuts.add(end - 2)
                i = end
            else:
                i += 1
        self.assertTrue(cuts)
        for cut in sorted(cuts):
            self.assertEqual(
                solve.decode(wire, chunks=[cut])["events"],
                expected,
                f"split between final two bytes ending at {cut + 1}",
            )

    def test_random_chunkings_agree(self):
        wire, expected = run_generator(records=6, seed=99)
        import random

        rng = random.Random(4242)
        for _ in range(200):
            sizes = []
            left = len(wire)
            while left > 0:
                size = rng.randint(1, min(7, left))
                sizes.append(size)
                left -= size
            self.assertEqual(solve.decode(wire, chunks=sizes)["events"], expected)


class StreamingBehaviourTests(unittest.TestCase):
    def test_idle_feeds_change_nothing(self):
        wire, expected = run_generator(records=1, seed=3)
        d = solve.TranscriptDecoder()
        events = []
        events.extend(d.feed(wire))
        self.assertEqual(events, expected)
        for _ in range(3):
            self.assertEqual(d.feed(b""), [])
            self.assertEqual(d.feed(bytearray()), [])
        self.assertEqual(d.total, len(wire))
        self.assertFalse(d.pending)

    def test_partial_control_string_emits_nothing(self):
        wire, expected = run_generator(records=1, seed=3)
        # Split just before the ESC that opens the topic annotation.
        topic = wire.index(b"\x1b]topic=")
        prefix_events = solve.decode(wire[:topic])["events"]
        d = solve.TranscriptDecoder()
        self.assertEqual(d.feed(wire[:topic]), prefix_events)
        self.assertFalse(d.pending)
        # Split inside the topic annotation: still nothing new, and pending.
        d = solve.TranscriptDecoder()
        before = d.feed(wire[: topic + 2])
        self.assertEqual(before, prefix_events)
        self.assertTrue(d.pending)
        self.assertEqual(d.feed(b""), [])
        self.assertTrue(d.pending)
        rest = d.feed(wire[topic + 2:])
        self.assertEqual(prefix_events + rest, expected)

    def test_annotation_visible_in_completing_block(self):
        wire, expected = run_generator(records=4, seed=17)
        end = wire.index(b"\x1b\\") + 2          # first annotation terminator
        label_events = [ev for ev in expected if ev[0] == end]
        self.assertTrue(label_events)
        self.assertEqual(label_events[0][1][0], "label")
        d = solve.TranscriptDecoder()
        got = d.feed(wire[:end])
        self.assertIn(label_events[0], got)
        self.assertFalse(d.pending)
        self.assertEqual(got + d.feed(wire[end:]), expected)

    def test_split_between_esc_and_backslash_of_terminator(self):
        wire, expected = run_generator(records=2, seed=8)
        end = wire.index(b"\x1b\\") + 1          # after ESC, before backslash
        d = solve.TranscriptDecoder()
        first = d.feed(wire[:end])
        self.assertTrue(d.pending)
        self.assertEqual(first, [ev for ev in expected if ev[0] <= end])
        second = d.feed(wire[end:])
        self.assertEqual(first + second, expected)

    def test_finish_drops_unfinished_sequence(self):
        d = solve.TranscriptDecoder()
        self.assertEqual(d.feed(b"A\x1b]topic=12"), [[1, ["plain", "A"]]])
        self.assertTrue(d.pending)
        self.assertEqual(d.finish(), [])
        self.assertFalse(d.pending)

    def test_finish_after_incomplete_csi(self):
        d = solve.TranscriptDecoder()
        self.assertEqual(d.feed(b"x\x1b[38;5"), [[1, ["plain", "x"]]])
        self.assertEqual(d.finish(), [])


class HandCraftedTests(unittest.TestCase):
    def test_single_label_offsets(self):
        wire = b"\x1b]topic=42\x1b\\"
        self.assertEqual(solve.decode(wire)["events"], [[len(wire), ["label", "42"]]])

    def test_text_newline_colour(self):
        wire = b"hi\x1b[0m\n"
        self.assertEqual(
            solve.decode(wire)["events"],
            [
                [1, ["plain", "h"]],
                [2, ["plain", "i"]],
                [7, ["line"]],
            ],
        )
        self.assertEqual(solve.decode(wire)["bytes"], 7)

    def test_empty_input(self):
        self.assertEqual(solve.decode(b""), {"bytes": 0, "events": []})

    def test_label_value_keeps_latin1_bytes(self):
        wire = b"\x1b]topic=caf\xe9\x1b\\"
        events = solve.decode(wire)["events"]
        self.assertEqual(events, [[len(wire), ["label", "caf\xe9"]]])

    def test_chunks_validation(self):
        with self.assertRaises(ValueError):
            solve.decode(b"abc", chunks=[2, 5])
        with self.assertRaises(ValueError):
            solve.decode(b"abc", chunks=[-1])


class CliTests(unittest.TestCase):
    def test_cli_json_stdin_bytewise(self):
        wire, expected = run_generator(records=4, seed=17)
        payload = json.dumps({"wire_base64": base64.b64encode(wire).decode("ascii")})
        out = subprocess.run(
            [sys.executable, os.path.join(HERE, "solve.py"), "--bytewise"],
            input=payload.encode(), check=True, stdout=subprocess.PIPE, cwd=HERE,
        ).stdout
        result = json.loads(out.decode("utf-8"))
        self.assertEqual(result, {"bytes": len(wire), "events": expected})

    def test_cli_chunked_stdin(self):
        wire, expected = run_generator(records=2, seed=31)
        payload = json.dumps({"wire_base64": base64.b64encode(wire).decode("ascii")})
        out = subprocess.run(
            [sys.executable, os.path.join(HERE, "solve.py"), "--chunks", "5,1,17"],
            input=payload.encode(), check=True, stdout=subprocess.PIPE, cwd=HERE,
        ).stdout
        self.assertEqual(json.loads(out.decode("utf-8"))["events"], expected)


class PerformanceTests(unittest.TestCase):
    def test_long_stream_is_linear(self):
        rows = 4000
        unit = b"\x1b[38;5;100mA\x1b]topic=1234\x1b\\Z\x1b[0m\n"
        wire = unit * rows
        sizes = []
        left = len(wire)
        for size in (1, 7, 4096) * (left // 4104 + 1):
            if left <= 0:
                break
            take = min(size, left)
            sizes.append(take)
            left -= take
        start = time.perf_counter()
        result = solve.decode(wire, chunks=sizes)
        elapsed = time.perf_counter() - start
        self.assertEqual(result["bytes"], len(wire))
        self.assertEqual(len(result["events"]), rows * 4)
        self.assertLess(elapsed, 20.0, f"decode took {elapsed:.2f}s")


if __name__ == "__main__":
    unittest.main(verbosity=2)
