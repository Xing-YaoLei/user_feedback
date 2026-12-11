"""Streaming decoder for captured terminal transcripts (AI-20261211-P10).

The captured transcript is a byte stream mixing three kinds of content:

* ordinary ASCII text, which is visible - every character is reported as a
  ``plain`` event and every newline as a ``line`` event;
* colour/control sequences that start with ``ESC [`` (CSI) and end on their
  final byte (0x40..0x7E) - they have no visible text and produce no event;
* topic annotations that start with ``ESC ]`` (OSC) and end with the two-byte
  terminator ``ESC \\`` - each completed annotation produces one ``label``
  event whose value is the text after the ``topic=`` key.

Each event is ``[received_bytes, [kind, ...]]`` where ``received_bytes`` is
the one-based count of wire bytes consumed up to and including the byte that
completed the event.  Control-string bytes count towards the position but are
never visible.

``feed(chunk)`` accepts arbitrary chunk boundaries.  A chunk may end between
the last two bytes of a control string (e.g. between ``0`` and ``m`` of a CSI,
or between the ``ESC`` and the ``\\`` closing a topic); such a prefix is
buffered and produces nothing, and the sequence completes later at the correct
absolute byte count, so event order is the same for any chunking.  Idle time
never produces events; only received bytes do.  ``finish()`` declares end of
stream and drops any unfinished sequence without emitting anything.
"""

from __future__ import annotations

import argparse
import base64
import json
import re
import sys

__all__ = [
    "Decoder",
    "TranscriptDecoder",
    "decode",
    "decode_wire",
    "EVENT_KINDS",
]

# Parser states.
GROUND = 0
ESC = 1
CSI = 2
OSC = 3
OSC_ESC = 4

ESC_BYTE = 0x1B
CSI_INTRO = 0x5B   # '['
OSC_INTRO = 0x5D   # ']'
ST_FINAL = 0x5C    # '\\'

# In the ground state only ESC and newline break a run of visible text.
_GROUND_SPECIAL = re.compile(rb"[\x1b\n]")

EVENT_KINDS = ("plain", "label", "line")


def _label_value(payload: bytes) -> str:
    """Visible value of a topic annotation payload (``topic=<value>``)."""
    text = payload.decode("latin-1")
    if text.startswith("topic="):
        return text[len("topic="):]
    return text


class TranscriptDecoder:
    """Incremental decoder: push received bytes, get completed events back.

    ``total`` is the number of bytes received so far (control-string bytes
    included).  ``pending`` reports whether a control string is currently
    buffered awaiting its terminator.
    """

    __slots__ = ("_state", "_total", "_osc")

    def __init__(self) -> None:
        self._state = GROUND
        self._total = 0
        self._osc = bytearray()

    @property
    def total(self) -> int:
        return self._total

    @property
    def pending(self) -> bool:
        return self._state != GROUND

    def feed(self, chunk) -> list:
        """Consume ``chunk`` (bytes-like) and return events completed by it."""
        if isinstance(chunk, str):
            raise TypeError("chunk must be bytes-like, not str")
        data = bytes(chunk)

        events: list = []
        state = self._state
        total = self._total
        osc = self._osc
        i = 0
        n = len(data)

        while i < n:
            if state == GROUND:
                m = _GROUND_SPECIAL.search(data, i)
                end = m.start() if m is not None else n
                if end > i:
                    base = total
                    for off in range(end - i):
                        events.append([base + off + 1, ["plain", chr(data[i + off])]])
                    total = base + (end - i)
                    i = end
                if i >= n:
                    break
                b = data[i]
                i += 1
                total += 1
                if b == ESC_BYTE:
                    state = ESC
                else:  # newline
                    events.append([total, ["line"]])

            elif state == ESC:
                b = data[i]
                i += 1
                total += 1
                if b == CSI_INTRO:
                    state = CSI
                elif b == OSC_INTRO:
                    state = OSC
                    osc.clear()
                else:
                    # Unsupported two-byte escape: invisible, no event.
                    state = GROUND

            elif state == CSI:
                j = i
                while j < n:
                    b = data[j]
                    if 0x40 <= b <= 0x7E:   # final byte completes the sequence
                        j += 1
                        state = GROUND
                        break
                    if b == ESC_BYTE:       # ESC cancels and restarts an escape
                        state = ESC
                        break
                    j += 1
                total += j - i
                i = j

            elif state == OSC:
                j = data.find(ESC_BYTE, i)
                end = n if j == -1 else j
                if end > i:
                    osc += data[i:end]
                    total += end - i
                    i = end
                if i >= n:
                    break
                total += 1                  # the ESC of a possible ST
                i += 1
                state = OSC_ESC

            else:  # OSC_ESC - the byte right after ESC inside an annotation
                b = data[i]
                if b == ST_FINAL:
                    i += 1
                    total += 1
                    state = GROUND
                    events.append([total, ["label", _label_value(bytes(osc))]])
                    osc.clear()
                else:
                    # ESC + non-backslash aborts the annotation; the ESC is
                    # dropped and this byte is read as an escape payload.
                    osc.clear()
                    state = ESC

        self._state = state
        self._total = total
        return events

    def finish(self) -> list:
        """Declare end of stream; unfinished sequences are dropped silently."""
        self._state = GROUND
        self._osc = bytearray()
        return []


# Friendly alias.
Decoder = TranscriptDecoder


def decode(wire, chunks=None, bytewise: bool = False) -> dict:
    """Decode ``wire`` (bytes-like), optionally split per ``chunks``.

    ``chunks`` is an iterable of chunk sizes; the remainder is fed last.
    ``bytewise=True`` forces one-byte chunks.  Returns
    ``{"bytes": <bytes received>, "events": [...]}``.
    """
    wire = bytes(wire)
    if bytewise:
        chunks = [1] * len(wire)

    decoder = TranscriptDecoder()
    events: list = []
    if chunks is None:
        events.extend(decoder.feed(wire))
    else:
        pos = 0
        for size in chunks:
            size = int(size)
            if size < 0:
                raise ValueError("chunk size must be non-negative")
            if pos + size > len(wire):
                raise ValueError("chunk sizes exceed input length")
            events.extend(decoder.feed(wire[pos:pos + size]))
            pos += size
        if pos < len(wire):
            events.extend(decoder.feed(wire[pos:]))
    events.extend(decoder.finish())
    return {"bytes": decoder.total, "events": events}


decode_wire = decode


def _parse_chunk_spec(spec):
    if spec is None:
        return None
    spec = spec.strip()
    if not spec:
        return []
    return [int(part) for part in spec.replace(" ", "").split(",") if part != ""]


def main(argv=None) -> int:
    cli = argparse.ArgumentParser(
        description="Decode a captured terminal transcript into events.")
    cli.add_argument("--wire", metavar="PATH",
                     help="binary transcript file; without it JSON is read from stdin")
    cli.add_argument("--chunks", metavar="SPEC",
                     help="comma separated chunk sizes, e.g. '12,13,99'")
    cli.add_argument("--chunk-size", type=int, metavar="N",
                     help="feed fixed-size chunks")
    cli.add_argument("--bytewise", action="store_true",
                     help="feed the transcript one byte at a time")
    args = cli.parse_args(argv)

    if args.wire:
        with open(args.wire, "rb") as fh:
            wire = fh.read()
    else:
        obj = json.load(sys.stdin)
        if "wire_base64" in obj:
            wire = base64.b64decode(obj["wire_base64"])
        elif "wire" in obj:
            wire = obj["wire"].encode("latin-1")
        else:
            raise SystemExit("input JSON needs 'wire_base64' or 'wire'")

    chunks = _parse_chunk_spec(args.chunks)
    if args.chunk_size is not None:
        if args.chunk_size <= 0:
            raise SystemExit("--chunk-size must be positive")
        chunks = [args.chunk_size] * ((len(wire) + args.chunk_size - 1) // args.chunk_size)
    if args.bytewise:
        chunks = [1] * len(wire)

    json.dump(decode(wire, chunks), sys.stdout, ensure_ascii=False)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
