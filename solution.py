"""Streaming decoder for the sparse training-column wire format (AI-20261211-P18).

Wire format of one column
=========================

The format is the one produced by the bundled generator ``P18.sparse_column``::

    +----------+---------------------------+---------------------------- ...
    | row cnt  | validity bitmap (LE bits) | unsigned LEB128 value(s) ...
    | 1 byte   | ceil(row_cnt / 8) bytes   | one per valid row, ascending
    +----------+---------------------------+---------------------------- ...

* The row count is a single byte (0..255).
* The bitmap uses least-significant-bit-first bit order: row ``i`` is bit
  ``i % 8`` of bitmap byte ``i // 8``.  Bits at index ``>= row_cnt`` are padding
  and never name a row.
* Each set bit contributes exactly one unsigned LEB128 varint, in ascending
  row order.
* Columns are concatenated; row numbers restart at 0 for every column.

Readability rules (the timing part of the task)
===============================================

* Nothing is readable before the bitmap of the current column is complete.
* As soon as the bitmap is complete, every leading empty row (rows before the
  first set bit) is readable as ``["cell", row, None]``, all at the byte count
  where the bitmap completed.  If the column has no set bit at all, that same
  point makes the whole column readable (all rows ``None``).
* After that, each value becomes readable the moment its varint completes and
  reports its original row number; the run of rows that follow it and are
  already known to be empty (from the bitmap) is readable in the same block,
  i.e. at the same byte count.
* Padding bits past the row count are ignored, so they can never consume bytes
  belonging to the next column.  All-empty columns and leading/trailing empty
  rows therefore cannot shift the row numbering of later columns.

API
===

``SparseColumnDecoder`` (aliases ``ColumnStreamDecoder``, ``StreamDecoder``) is
an incremental decoder::

    dec = SparseColumnDecoder()
    events = dec.feed(chunk)              # list of ["cell", row, value_or_None]
    timed  = dec.feed_timed(chunk)        # list of (bytes_received, event)

``bytes_received`` is the total number of bytes fed to the decoder (it includes
an incomplete column tail), while the offset carried by each event is the
1-based position of the byte that completed it; ``bytes_consumed`` exposes that
consumed position.  An empty chunk returns ``[]`` and changes neither counter.
Events are emitted exactly once, in wire order, and never retracted.
``at_boundary()`` is true when everything received ends exactly at a column
boundary.

``decode(wire)`` returns the plain event list; ``decode_timed(wire)`` returns
``(offset, event)`` pairs, optionally fed in chunks of ``chunk_size`` bytes.
The result does not depend on the chunking.
"""

from __future__ import annotations

from typing import List, Optional, Sequence, Tuple, Union

__all__ = [
    "SparseColumnDecoder",
    "ColumnStreamDecoder",
    "StreamDecoder",
    "encode_varint",
    "decode",
    "decode_events",
    "decode_timed",
    "decode_with_offsets",
]

BytesLike = Union[bytes, bytearray, memoryview]
Event = List  # ["cell", row, value_or_None]
TimedEvent = Tuple[int, Event]


def encode_varint(value: int) -> bytes:
    """Encode ``value`` as unsigned LEB128 (little-endian base-128)."""
    if not isinstance(value, int) or isinstance(value, bool):
        raise TypeError("varint value must be an int")
    if value < 0:
        raise ValueError("varint values are unsigned")
    out = bytearray()
    while value >= 0x80:
        out.append((value & 0x7F) | 0x80)
        value >>= 7
    out.append(value)
    return bytes(out)


class SparseColumnDecoder:
    """Incremental decoder for a stream of sparse columns."""

    __slots__ = (
        "_buf",
        "_idx",
        "_pos",
        "_received",
        "_rows",
        "_bitmap_len",
        "_bitmap",
        "_valid",
        "_valid_pos",
        "_state",
    )

    _STATE_ROWS = 0
    _STATE_BITMAP = 1
    _STATE_VALUES = 2

    # A value is an arbitrary unsigned varint; guard against a missing
    # terminator in corrupt input without rejecting legitimate huge values.
    _MAX_VARINT_BYTES = 64

    def __init__(self) -> None:
        self._buf = bytearray()
        self._idx = 0  # cursor into _buf
        self._pos = 0  # bytes consumed from the start of the stream
        self._received = 0  # bytes handed to feed(), including incomplete tails
        self._rows = 0
        self._bitmap_len = 0
        self._bitmap = bytearray()
        self._valid: List[int] = []
        self._valid_pos = 0
        self._state = self._STATE_ROWS

    # ------------------------------------------------------------ public API

    @property
    def bytes_received(self) -> int:
        """Total number of bytes fed so far (including an incomplete column tail)."""
        return self._received

    @property
    def bytes_consumed(self) -> int:
        """Number of bytes fully consumed; the 1-based offset reported with events."""
        return self._pos

    def feed(self, chunk: BytesLike) -> List[Event]:
        """Consume ``chunk``; return the events that became readable, in order."""
        return [event for _, event in self.feed_timed(chunk)]

    # Conventional alternative spelling for push-style parsers.
    push = feed

    def feed_timed(self, chunk: BytesLike) -> List[TimedEvent]:
        """Consume ``chunk``; return ``(bytes_received, event)`` pairs, in order."""
        if not isinstance(chunk, (bytes, bytearray, memoryview)):
            raise TypeError("feed() expects a bytes-like object")
        if not chunk:
            return []  # idle input never changes the result
        self._received += len(chunk)
        self._buf.extend(chunk)
        out: List[TimedEvent] = []
        self._drain(out)
        if self._idx:
            del self._buf[: self._idx]
            self._idx = 0
        return out

    def at_boundary(self) -> bool:
        """True when everything received so far ends exactly at a column boundary."""
        return self._state == self._STATE_ROWS and len(self._buf) == self._idx

    def finish(self) -> List[TimedEvent]:
        """Signal end of stream; fail loudly if the last column is truncated."""
        if not self.at_boundary():
            pending = len(self._buf) - self._idx
            where = {
                self._STATE_ROWS: "row count not received",
                self._STATE_BITMAP: "bitmap incomplete",
                self._STATE_VALUES: "values still expected (row %s)"
                % (self._valid[self._valid_pos] if self._valid_pos < len(self._valid) else "?"),
            }[self._state]
            raise ValueError(
                "truncated stream at byte %d: %s, %d byte(s) buffered"
                % (self._pos, where, pending)
            )
        return []

    def reset(self) -> None:
        """Return to the initial state (as if no bytes had been fed)."""
        self.__init__()

    def _take(self, count: int) -> None:
        self._idx += count
        self._pos += count

    def _drain(self, out: List[TimedEvent]) -> None:
        while True:
            if self._state == self._STATE_ROWS:
                if len(self._buf) - self._idx < 1:
                    return
                self._rows = self._buf[self._idx]
                self._take(1)
                self._bitmap_len = (self._rows + 7) // 8
                self._bitmap = bytearray()
                self._state = self._STATE_BITMAP

            elif self._state == self._STATE_BITMAP:
                need = self._bitmap_len - len(self._bitmap)
                avail = len(self._buf) - self._idx
                if avail < need:
                    self._bitmap += self._buf[self._idx :]
                    self._take(avail)
                    return
                if need:
                    self._bitmap += self._buf[self._idx : self._idx + need]
                    self._take(need)
                self._open_column(out)

            else:  # _STATE_VALUES
                if self._valid_pos >= len(self._valid):
                    self._state = self._STATE_ROWS
                    continue
                got = self._peek_varint()
                if got is None:
                    return
                value, used = got
                self._take(used)
                row = self._valid[self._valid_pos]
                out.append((self._pos, ["cell", row, value]))
                nxt = (
                    self._valid[self._valid_pos + 1]
                    if self._valid_pos + 1 < len(self._valid)
                    else self._rows
                )
                # Rows after this value that the bitmap already proves empty
                # form one readable block at the same byte count.
                for empty in range(row + 1, nxt):
                    out.append((self._pos, ["cell", empty, None]))
                self._valid_pos += 1
                if self._valid_pos >= len(self._valid):
                    self._state = self._STATE_ROWS

    def _open_column(self, out: List[TimedEvent]) -> None:
        rows = self._rows
        bitmap = self._bitmap
        # Only rows < row_count exist; padding bits are ignored.
        valid = [row for row in range(rows) if bitmap[row >> 3] & (1 << (row & 7))]
        self._valid = valid
        self._valid_pos = 0
        first = valid[0] if valid else rows
        for empty in range(first):
            out.append((self._pos, ["cell", empty, None]))
        self._state = self._STATE_VALUES if valid else self._STATE_ROWS

    def _peek_varint(self) -> Optional[Tuple[int, int]]:
        value = 0
        shift = 0
        i = self._idx
        end = len(self._buf)
        while i < end:
            byte = self._buf[i]
            value |= (byte & 0x7F) << shift
            i += 1
            if byte < 0x80:
                return value, i - self._idx
            shift += 7
            if shift >= 7 * self._MAX_VARINT_BYTES:
                raise ValueError(
                    "varint longer than %d bytes" % self._MAX_VARINT_BYTES
                )
        return None  # incomplete; wait for more bytes


# Both spellings are used in the task wording; keep one canonical class.
ColumnStreamDecoder = SparseColumnDecoder
StreamDecoder = SparseColumnDecoder


def decode_timed(wire: BytesLike, chunk_size: Optional[int] = None) -> List[TimedEvent]:
    """Decode ``wire`` into ``(bytes_received, event)`` pairs.

    ``chunk_size`` only controls how bytes are handed to the decoder; the
    result is identical for every chunking (and for empty chunks in between).
    """
    wire = bytes(wire)
    decoder = SparseColumnDecoder()
    events: List[TimedEvent] = []
    if chunk_size is None:
        events.extend(decoder.feed_timed(wire))
    else:
        if chunk_size <= 0:
            raise ValueError("chunk_size must be positive")
        for start in range(0, len(wire), chunk_size):
            events.extend(decoder.feed_timed(wire[start : start + chunk_size]))
    return events


decode_with_offsets = decode_timed


def decode_events(wire: BytesLike) -> List[Event]:
    """Decode ``wire`` into the plain list of cell events."""
    return [event for _, event in decode_timed(wire)]


def decode(wire: BytesLike) -> List[Event]:
    """Alias of :func:`decode_events`."""
    return decode_events(wire)


# --------------------------------------------------------------------- CLI


def _main(argv: Optional[Sequence[str]] = None) -> int:
    import argparse
    import base64
    import json
    import os
    import random
    import sys

    parser = argparse.ArgumentParser(
        description="Decode sparse-column wire bytes into cell events."
    )
    parser.add_argument(
        "path",
        nargs="?",
        default="-",
        help="JSON with wire_base64 (as P18.py prints), a raw binary file, or "
        "`-` for stdin",
    )
    parser.add_argument(
        "--generate",
        nargs=2,
        type=int,
        metavar=("RECORDS", "SEED"),
        help="build the wire with the bundled P18.py generator instead of reading a file",
    )
    parser.add_argument(
        "--format",
        choices=("timed", "plain"),
        default="timed",
        help="timed: [[bytes, event], ...] (default); plain: [event, ...]",
    )
    parser.add_argument("--chunk", type=int, default=None, help="feed N bytes at a time")
    parser.add_argument(
        "--check",
        action="store_true",
        help="compare with the expected events when the input carries them; exit 1 on mismatch",
    )
    args = parser.parse_args(argv)

    payload = None
    if args.generate:
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        import P18  # type: ignore  (bundled generator)

        generated = P18.sparse_column(random.Random(args.generate[1]), args.generate[0])
        wire = bytes(generated.data)
        payload = {"events": generated.events}
    else:
        stream = sys.stdin.buffer if args.path == "-" else open(args.path, "rb")
        try:
            raw = stream.read()
        finally:
            if stream is not sys.stdin.buffer:
                stream.close()
        try:
            payload = json.loads(raw.decode("utf-8"))
            wire = base64.b64decode(payload["wire_base64"])
        except (UnicodeDecodeError, json.JSONDecodeError, KeyError, TypeError):
            payload = None
            wire = raw

    timed = decode_timed(wire, args.chunk)
    if args.format == "timed":
        result = [[offset, event] for offset, event in timed]
    else:
        result = [event for _, event in timed]
    print(json.dumps(result, ensure_ascii=True))

    if args.check and payload is not None and "events" in payload:
        expected = [[offset, event] for offset, event in payload["events"]]
        actual = [[offset, event] for offset, event in timed]
        if actual != expected:
            print("MISMATCH: expected %d events, got %d"
                  % (len(expected), len(actual)), file=sys.stderr)
            return 1
        print("OK: %d events on %d bytes" % (len(actual), len(wire)), file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(_main())
