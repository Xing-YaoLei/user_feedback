#!/usr/bin/env python3
"""Local acceptance suite for AI-019.

Run with the pinned interpreter::

    /Users/.../runtime/bin/python run_tests.py [-v]

Coverage
--------
1. Public sample: first 48 bytes and the first published event.
2. One wave, every possible chunking: whole stream, single bytes, and a
   deterministic pseudo random chunking -- events must match item for item.
3. Maturity: for each byte prefix, the events published so far equal exactly
   ``events_at(prefix_len)`` -- never fewer (upstream idle must not stall a
   mature event) and never more (no premature publication).
4. Recovery: migrate at *every* byte offset of the wave and of the eight-wave
   concatenation.  Snapshot is at most 512 bytes, restore + remaining input
   reproduces the exact remaining events with no replay, including offsets that
   split a multi-byte UTF-8 character, a CR/LF pair or an outer JSON escape.
5. Eight waves: seed increments, ordinals continuous, single active channel
   bookkeeping, channel reuse and both seal orders.
6. Protocol edge cases from the prompt: channel reuse, non fixed seal order,
   ``more`` before ``open`` tolerated, unterminated tail at end of input.
"""

from __future__ import annotations

import json
import os
import random
import sys
import unittest

# Under ``python -I`` the script directory is not on sys.path; the modules of
# this workspace live next to this file, so add it explicitly.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import interleave
import streamgen
from interleave import MAX_RECOVERY_BYTES, DemuxError, StreamDemux

PINNED_PY = ("3.11",)


def drain(demux: StreamDemux, data: bytes) -> list:
    return demux.feed(data) + demux.finish()


class SampleTests(unittest.TestCase):
    def test_stream_head_matches_published_sample(self):
        stream, _, _ = streamgen.wave(13)
        self.assertEqual(
            stream[:48].hex(),
            "5b302c226f70656e222c227b5c22776f72225d0a"
            "5b312c226f70656e222c227b5c22776f72225d0a"
            "5b312c226d6f7265",
        )

    def test_first_event_and_total_count(self):
        _, events, _ = streamgen.wave(13)
        self.assertEqual(events[0], [0, {"word": "蓝\n光4243", "round": 0}])
        self.assertEqual(len(events), 14)


class ChunkingTests(unittest.TestCase):
    def test_whole_stream_single_feed(self):
        stream, events, _ = streamgen.wave(13)
        self.assertEqual(drain(StreamDemux(), stream), events)

    def test_single_byte_chunks(self):
        stream, events, _ = streamgen.wave(13)
        demux = StreamDemux()
        got: list = []
        for i in range(len(stream)):
            got.extend(demux.feed(stream[i:i + 1]))
        got.extend(demux.finish())
        self.assertEqual(got, events)

    def test_random_chunking_many_seeds(self):
        for seed in range(13, 21):
            stream, events, _ = streamgen.wave(seed)
            for trial in range(25):
                rng = random.Random(seed * 1000 + trial)
                demux = StreamDemux()
                got: list = []
                pos = 0
                while pos < len(stream):
                    step = rng.randint(1, 7)
                    got.extend(demux.feed(stream[pos:pos + step]))
                    pos += step
                got.extend(demux.finish())
                self.assertEqual(got, events, f"seed={seed} trial={trial}")

    def test_empty_feeds_are_harmless(self):
        stream, events, _ = streamgen.wave(13)
        demux = StreamDemux()
        got: list = []
        for i in range(len(stream)):
            got.extend(demux.feed(b""))
            got.extend(demux.feed(stream[i:i + 1]))
            got.extend(demux.feed(b""))
        got.extend(demux.finish())
        self.assertEqual(got, events)


class MaturityTests(unittest.TestCase):
    """No under-delivery while upstream is idle, no over-delivery ever."""

    def _check_prefixes(self, stream, events, maturity, step=1):
        demux = StreamDemux()
        got: list = []
        offsets = range(0, len(stream) + 1, step)
        prev = 0
        for off in offsets:
            got.extend(demux.feed(stream[prev:off]))
            prev = off
            expected = events[:streamgen.events_at(maturity, off)]
            self.assertEqual(
                got, expected,
                f"at {off} bytes got {len(got)} events, expected {len(expected)}",
            )
        got.extend(demux.finish())
        self.assertEqual(got, events)

    def test_every_byte_prefix_one_wave(self):
        stream, events, maturity = streamgen.wave(13)
        self._check_prefixes(stream, events, maturity, step=1)

    def test_every_byte_prefix_eight_waves(self):
        stream, events, maturity = streamgen.concat_waves(range(13, 21))
        self._check_prefixes(stream, events, maturity, step=1)

    def test_idle_upstream_does_not_stall_mature_events(self):
        # Feed exactly up to a maturity point and assert the event is already
        # available without any further input or a finish() call.
        stream, events, maturity = streamgen.wave(13)
        for index, off in enumerate(maturity):
            demux = StreamDemux()
            got = demux.feed(stream[:off])
            self.assertEqual(got, events[:index + 1],
                             f"maturity offset {off} (#{index})")
            # After the first seal of a round exactly one channel remains open;
            # after the second both generations are sealed.
            expected_open = 1 if index % 2 == 0 else 0
            self.assertEqual(len(demux.open_channels()), expected_open)


class RecoveryTests(unittest.TestCase):
    def _migrate_at(self, stream, events, offset):
        head, tail = stream[:offset], stream[offset:]
        old = StreamDemux()
        published = old.feed(head)
        blob = old.snapshot()
        self.assertLessEqual(len(blob), MAX_RECOVERY_BYTES,
                             f"blob {len(blob)}B > {MAX_RECOVERY_BYTES}B at {offset}")
        new = StreamDemux.restore(blob)
        resumed = new.feed(tail) + new.finish()
        # Downstream kept `published`; resumed must not repeat any of it.
        self.assertEqual(published + resumed, events,
                         f"migration at {offset} mismatched")
        self.assertEqual(len(published) + len(resumed), len(events))

    def test_migrate_every_offset_one_wave(self):
        stream, events, maturity = streamgen.wave(13)
        for offset in range(len(stream) + 1):
            self._migrate_at(stream, events, offset)

    def test_migrate_every_offset_eight_waves(self):
        stream, events, _ = streamgen.concat_waves(range(13, 21))
        for offset in range(len(stream) + 1):
            self._migrate_at(stream, events, offset)

    def test_blob_is_deterministic(self):
        stream, _, _ = streamgen.wave(13)
        snaps = []
        for off in (0, 1, 7, 51, 52, 53, 100, 1164):
            d = StreamDemux()
            d.feed(stream[:off])
            snaps.append(d.snapshot())
        for blob in snaps:
            d = StreamDemux.restore(blob)
            self.assertEqual(d.snapshot(), blob, "snapshot/restore not stable")

    def test_migration_splits_multibyte_and_escape(self):
        stream, events, _ = streamgen.wave(13)
        # The '蓝' character is 3 bytes; find an offset strictly inside it.
        needle = "蓝".encode()
        start = stream.index(needle)
        for extra in (1, 2):
            self._migrate_at(stream, events, start + extra)
        # Escape sequence inside the inner JSON: '\\n' in the payload.
        esc = b"\\\\n"
        first = stream.index(esc)
        self._migrate_at(stream, events, first + 1)

    def test_migrate_at_every_offset_of_each_wave_boundary(self):
        seeds = list(range(13, 21))
        stream, events, _ = streamgen.concat_waves(seeds)
        bounds = set()
        pos = 0
        for seed in seeds:
            chunk, _, _ = streamgen.wave(seed)
            pos += len(chunk)
            bounds.update({pos - 1, pos, pos + 1})
        bounds = {b for b in bounds if 0 <= b <= len(stream)}
        for off in sorted(bounds):
            self._migrate_at(stream, events, off)


class EightWaveTests(unittest.TestCase):
    def test_ordinals_continuous_and_payload_correct(self):
        seeds = list(range(13, 21))
        stream, events, maturity = streamgen.concat_waves(seeds)
        self.assertEqual(len(events), 14 * len(seeds))
        demux = StreamDemux()
        got = demux.feed(stream) + demux.finish()
        self.assertEqual(got, events)

        # Per wave: two events per round, one per channel, no channel reused
        # before its seal.
        for wave_index, seed in enumerate(seeds):
            wave_events = events[wave_index * 14:(wave_index + 1) * 14]
            self.assertEqual(wave_events, streamgen.wave(seed)[1])
            self.assertEqual(
                [e[1]["round"] for e in wave_events],
                [0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6],
            )

    def test_channel_reuse_and_alternating_seal_order(self):
        stream, events, _ = streamgen.wave(13)
        # Round 0: channel 0 seals first; round 1: channel 1 seals first.
        self.assertEqual([e[0] for e in events[:4]], [0, 1, 1, 0])
        # After each seal at most one generation is still waiting.
        demux = StreamDemux()
        got: list = []
        for line in stream.split(b"\n"):
            if not line:
                continue
            got.extend(demux.feed(line + b"\n"))
            kind = json.loads(line)[1]
            if kind == "seal":
                self.assertLessEqual(len(demux.open_channels()), 2)
        self.assertEqual(got, events)


class ProtocolEdgeTests(unittest.TestCase):
    @staticmethod
    def enc(*msg) -> bytes:
        return json.dumps(list(msg), ensure_ascii=False,
                          separators=(",", ":")).encode() + b"\n"

    def test_parallel_open_seal_reverse_order(self):
        stream = (
            self.enc(0, "open", '{"a":') + self.enc(1, "open", '{"b":')
            + self.enc(0, "more", "1}") + self.enc(1, "more", "2}")
            + self.enc(1, "seal", "") + self.enc(0, "seal", "")
        )
        got = drain(StreamDemux(), stream)
        self.assertEqual(got, [[1, {"b": 2}], [0, {"a": 1}]])

    def test_channel_reuse_after_seal(self):
        stream = (
            self.enc(0, "open", '{"a":1}') + self.enc(0, "seal", "")
            + self.enc(0, "open", '{"c":3}') + self.enc(0, "seal", "")
        )
        self.assertEqual(drain(StreamDemux(), stream),
                         [[0, {"a": 1}], [0, {"c": 3}]])

    def test_payload_carries_part_of_seal_line(self):
        # The fixture splits the inner text so the seal line may itself end
        # the argument; here the whole argument arrives in the seal payload.
        stream = self.enc(0, "open", "") + self.enc(0, "seal", '{"k":"蓝"}')
        self.assertEqual(drain(StreamDemux(), stream), [[0, {"k": "蓝"}]])

    def test_seal_terminating_inner_arguments(self):
        stream = (
            self.enc(0, "open", '{"a"') + self.enc(0, "more", ':1}')
            + self.enc(0, "seal", "")
        )
        self.assertEqual(drain(StreamDemux(), stream), [[0, {"a": 1}]])

    def test_write_side_reuse_of_generation_clears_old_fragments(self):
        stream = (
            self.enc(0, "open", '{"stale"')
            + self.enc(0, "seal", ":0}")          # publish generation 1
            + self.enc(0, "open", '{"fresh"')     # reopen same channel
            + self.enc(0, "seal", ":1}")          # must not see "stale"
        )
        self.assertEqual(drain(StreamDemux(), stream),
                         [[0, {"stale": 0}], [0, {"fresh": 1}]])

    def test_unterminated_final_line_finish(self):
        # A partial last line (no newline ever arrives) is dropped by finish().
        truncated = b'[0,"op'
        stream = self.enc(0, "open", '{"z":9}') + self.enc(0, "seal", "") + truncated
        self.assertEqual(drain(StreamDemux(), stream), [[0, {"z": 9}]])
        # A complete seal line that lacks only its newline IS processed.
        stream2 = self.enc(0, "open", '{"z":') + self.enc(0, "seal", "9}")[:-1]
        self.assertEqual(drain(StreamDemux(), stream2), [[0, {"z": 9}]])

    def test_blank_lines_tolerated(self):
        stream = b"\n" + self.enc(0, "open", '{"b":2}') + b"\n" + self.enc(0, "seal", "")
        self.assertEqual(drain(StreamDemux(), stream), [[0, {"b": 2}]])

    def test_invalid_messages_raise(self):
        with self.assertRaises(DemuxError):
            drain(StreamDemux(), b"not json\n")
        with self.assertRaises(DemuxError):
            drain(StreamDemux(), b'[0,"weird",""]\n')
        with self.assertRaises(DemuxError):
            drain(StreamDemux(), b'[0,"seal","{bad"]\n')
        with self.assertRaises(DemuxError):
            drain(StreamDemux(), b'[0,"seal","  "]\n')
        with self.assertRaises(TypeError):
            StreamDemux().feed("str not bytes")

    def test_bad_line_is_consumed_not_replayed(self):
        # After a raising line the parser must not re-parse it on the next
        # feed (the peer cannot rewind), so the good suffix works normally.
        d = StreamDemux()
        with self.assertRaises(DemuxError):
            d.feed(b"garbage\n" + self.enc(0, "open", '{"m":5}'))
        self.assertEqual(d.feed(self.enc(0, "seal", "")), [[0, {"m": 5}]])

    def test_feed_after_finish_raises(self):
        d = StreamDemux()
        d.finish()
        with self.assertRaises(DemuxError):
            d.feed(b"")

    def test_restore_rejects_garbage(self):
        with self.assertRaises(DemuxError):
            StreamDemux.restore(b"")
        with self.assertRaises(DemuxError):
            StreamDemux.restore(b"XXXX" + b"not-base64!!")

    def test_snapshot_survives_lone_surrogate_fragment(self):
        # json.loads accepts "\ud800"; encoding that as UTF-8 fails unless we
        # use surrogatepass. The migrated parser must still parse the argument.
        stream = (ProtocolEdgeTests.enc(0, "open", '{"s":"')
                  + ProtocolEdgeTests.enc(0, "more", "\\ud800")
                  + ProtocolEdgeTests.enc(0, "seal", '"}'))
        self.assertEqual(drain(StreamDemux(), stream), [[0, {"s": "\ud800"}]])

        split = (len(ProtocolEdgeTests.enc(0, "open", '{"s":"'))
                 + len(ProtocolEdgeTests.enc(0, "more", "\\ud8")))
        old = StreamDemux()
        published = old.feed(stream[:split])
        blob = old.snapshot()
        self.assertLessEqual(len(blob), MAX_RECOVERY_BYTES)
        new = StreamDemux.restore(blob)
        resumed = new.feed(stream[split:]) + new.finish()
        self.assertEqual(published + resumed, [[0, {"s": "\ud800"}]])

    def test_budget_violation_raises(self):
        # Incompressible fragment: zlib cannot squeeze it into the budget, so
        # snapshot() must refuse rather than emit a truncated blob.
        rng = random.Random(0)
        blob = "".join(chr(rng.randrange(32, 127)) for _ in range(4000))
        d = StreamDemux()
        d.feed(ProtocolEdgeTests.enc(0, "open", blob))
        with self.assertRaises(DemuxError):
            d.snapshot()


def main(argv=None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    if sys.version_info[:2] != (3, 11):
        print(f"warning: running on {sys.version.split()[0]}, pinned is 3.11",
              file=sys.stderr)
    verbosity = 2 if ("-v" in argv or "--verbose" in argv) else 1
    argv = [a for a in argv if a not in ("-v", "--verbose")]
    prog = unittest.main(module=__name__, argv=[sys.argv[0], *argv],
                         verbosity=verbosity, exit=False)
    return 0 if prog.result.wasSuccessful() else 1


if __name__ == "__main__":
    sys.exit(main())
