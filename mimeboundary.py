"""Incremental, byte-resumable parser for the ``--MIX`` MIME-like response (AI-028).

Wire shape produced by the bundled ``fixture.py``::

    --MIX\\r\\n                          # stream preamble boundary line
    ID: <n>\\r\\n\\r\\n                  # part header carrying the segment id
    <arbitrary binary body>             # may contain a whole near-boundary
                                        # line such as \\r\\n--MIXx<...>
    \\r\\n--MIX\\r\\n                    # ordinary legal boundary (ends part)
    ...
    \\r\\n--MIX--\\r\\n                  # closing legal boundary (last part)

Accounting rule (this is exactly what the fixture events assert): the CRLF
immediately before ``--MIX`` is the *leading CRLF of the delimiter*, so the
published ``(id, byte_count, crc32)`` cover the raw body only -- the delimiter
bytes are never counted.  A look-alike line whose byte right after ``--MIX`` is
not the legal continuation (``CR`` for the ordinary boundary, ``-`` for the
closing boundary) is an ordinary body line and every one of its bytes is counted
and checksummed.

Streaming properties
--------------------
* :meth:`MimeBoundaryParser.feed` never blocks and never waits for more input.
  Each event is returned in the very ``feed`` call that consumes the final LF
  of the complete legal boundary -- even if the upstream is still open and the
  next byte has not arrived.
* Length and CRC32 are updated incrementally, so the per-part state is O(1)
  with respect to body size.  While scanning a body only the last
  ``len(longest_boundary) - 1 == 10`` bytes are retained as an unresolved
  tail; every older byte is committed to the length/CRC immediately.
* :meth:`MimeBoundaryParser.snapshot` serialises the *complete* parser state
  (phase, current id, running CRC/length, header line + after-CR flag,
  preamble tail, body tail) into one self-contained, checksummed blob of at
  most :data:`STATE_LIMIT` (512) bytes.  :meth:`MimeBoundaryParser.restore`
  rebuilds an identical parser from that blob alone.  Events already returned
  stay with the caller/downstream; the parser keeps no published-event list, so
  a restored instance can never re-emit a previous segment's digest.

Only the Python 3.11 standard library is used.
"""

from __future__ import annotations

import struct
import zlib

__all__ = [
    "STATE_LIMIT",
    "MAGIC",
    "VERSION",
    "PREAMBLE_LINE",
    "BOUNDARY_ORDINARY",
    "BOUNDARY_CLOSING",
    "ProtocolError",
    "StateError",
    "StateTooLarge",
    "MimeBoundaryParser",
    "parse_stream",
    "iter_events",
]

#: Public contract: one serialised recovery blob must fit in 512 bytes.
STATE_LIMIT = 512

#: Blob framing magic/version (kept short so the state budget is generous).
MAGIC = b"MP28"
VERSION = 1

#: The opening preamble line at offset 0 of every well-formed wave.
PREAMBLE_LINE = b"--MIX\r\n"

#: Complete legal delimiters, including the leading CRLF that belongs to the
#: delimiter (and therefore is excluded from the preceding body's accounting).
BOUNDARY_ORDINARY = b"\r\n--MIX\r\n"      # 9 bytes
BOUNDARY_CLOSING = b"\r\n--MIX--\r\n"     # 11 bytes

_MAX_BOUNDARY_LEN = max(len(BOUNDARY_ORDINARY), len(BOUNDARY_CLOSING))  # 11
#: Any boundary split across two feeds has at most 10 bytes already in hand
#: before its final byte, so retaining the last 10 body-phase bytes is enough
#: to preserve a spanning candidate.
_BODY_HOLD_KEEP = _MAX_BOUNDARY_LEN - 1

#: Defensive cap on a single header line (the task headers are ~6 bytes).
_MAX_HEADER_LINE = 256

_PHASE_PREAMBLE = 0
_PHASE_HEADERS = 1
_PHASE_BODY = 2
_PHASE_DONE = 3
_PHASE_NAMES = ("preamble", "headers", "body", "done")

_FLAG_HEADER_AFTER_CR = 0x01


class ProtocolError(ValueError):
    """The byte stream violates the MIME-like wire grammar."""


class StateError(ValueError):
    """A recovery blob is truncated, corrupted or unsupported."""


class StateTooLarge(StateError):
    """The serialised state does not fit the 512-byte recovery budget."""


# --------------------------------------------------------------------- helpers


def coerce_bytes(chunk) -> bytes:
    """Accept ``bytes``/``bytearray``/``memoryview``; reject ``str``."""

    if isinstance(chunk, bytes):
        return chunk
    if isinstance(chunk, str):
        raise TypeError("feed() accepts bytes-like chunks, not str")
    if isinstance(chunk, (bytearray, memoryview)):
        return bytes(chunk)
    try:
        return bytes(memoryview(chunk))
    except TypeError as exc:  # pragma: no cover - defensive
        raise TypeError(f"feed() accepts bytes-like chunks, got {type(chunk)!r}") from exc


def _locate_boundary(buf: bytes):
    """Return ``(start, end, is_closing)`` of the earliest legal boundary.

    ``None`` when neither complete delimiter occurs in ``buf``.  The two
    patterns cannot overlap at one start (they differ at the byte after
    ``--MIX``), and a closing delimiter contains no ordinary one.
    """

    at_ord = buf.find(BOUNDARY_ORDINARY)
    at_close = buf.find(BOUNDARY_CLOSING)
    if at_ord < 0:
        if at_close < 0:
            return None
        return at_close, at_close + len(BOUNDARY_CLOSING), True
    if at_close < 0 or at_ord <= at_close:
        return at_ord, at_ord + len(BOUNDARY_ORDINARY), False
    return at_close, at_close + len(BOUNDARY_CLOSING), True


def _put_u16(buf: bytearray, raw: bytes) -> None:
    if len(raw) > 0xFFFF:
        raise StateTooLarge("a state field exceeds 65535 bytes")
    buf += struct.pack(">H", len(raw))
    buf += raw


def _put_varint(buf: bytearray, value: int) -> None:
    """Unsigned LEB128 (same encoding family as the fixture's ``vi``)."""

    if value < 0:
        raise StateError("varint value must be non-negative")
    while value >= 128:
        buf.append((value & 0x7F) | 0x80)
        value >>= 7
    buf.append(value)


class _Reader:
    __slots__ = ("p", "pos")

    def __init__(self, payload: bytes) -> None:
        self.p = payload
        self.pos = 0

    def u8(self) -> int:
        if self.pos + 1 > len(self.p):
            raise StateError("truncated state payload")
        v = self.p[self.pos]
        self.pos += 1
        return v

    def take(self, n: int) -> bytes:
        if self.pos + n > len(self.p):
            raise StateError("truncated state payload")
        v = self.p[self.pos:self.pos + n]
        self.pos += n
        return v

    def u16_field(self) -> bytes:
        n = struct.unpack(">H", self.take(2))[0]
        return self.take(n)

    def varint(self) -> int:
        value = 0
        shift = 0
        for _ in range(10):
            b = self.u8()
            value |= (b & 0x7F) << shift
            if not (b & 0x80):
                return value
            shift += 7
        raise StateError("varint too long")

    def expect_end(self) -> None:
        if self.pos != len(self.p):
            raise StateError("trailing bytes in state payload")


def _coerce_id(raw: bytes):
    """Numeric ids become ``int`` (so events match fixture ``[i, …]``);
    other ids are preserved as UTF-8 strings."""

    if raw and all(0x30 <= c <= 0x39 for c in raw):
        return int(raw)
    return raw.decode("utf-8", "surrogateescape")


# ---------------------------------------------------------------------- parser


class MimeBoundaryParser:
    """Incremental MIME-ish multipart parser with bounded resumable state.

    Typical use::

        p = MimeBoundaryParser()
        for chunk in arbitrary_byte_chunks:
            for event in p.feed(chunk):
                handle(event)          # event == [id, byte_count, crc32]

        blob = p.snapshot()            # <= 512 bytes at any cut
        p2 = MimeBoundaryParser.restore(blob)
        for chunk in remaining_chunks:
            handle(p2.feed(chunk))
    """

    __slots__ = (
        "_phase",
        "_broken",
        "_pre",
        "_h_line",
        "_h_after_cr",
        "_id",
        "_crc",
        "_blen",
        "_hold",
    )

    def __init__(self) -> None:
        self._phase: int = _PHASE_PREAMBLE
        self._broken: bool = False
        #: Unmatched prefix of the opening preamble line (bounded by 7).
        self._pre = bytearray()
        #: Bytes of the header line currently being accumulated (no terminator).
        self._h_line = bytearray()
        #: Previous header byte was CR; a following LF is the CRLF terminator.
        self._h_after_cr: bool = False
        #: ID of the part whose body is open (None until the ID line is seen).
        self._id = None
        #: Running CRC32 of committed body bytes.
        self._crc: int = 0
        #: Count of committed body bytes.
        self._blen: int = 0
        #: Uncommitted tail of the current body-phase input (<= 10 bytes).
        self._hold: bytes = b""

    # ------------------------------------------------------------ introspection

    @property
    def phase(self) -> str:
        return _PHASE_NAMES[self._phase]

    @property
    def broken(self) -> bool:
        return self._broken

    @property
    def body_bytes(self) -> int:
        """Committed body length of the in-progress part (excludes the hold)."""

        return self._blen

    @property
    def body_crc32(self) -> int:
        """CRC32 of the committed body prefix of the in-progress part."""

        return self._crc & 0xFFFFFFFF

    @property
    def held_tail(self) -> bytes:
        """The small unresolved suffix retained for boundary spanning."""

        return self._hold

    # ------------------------------------------------------------------ feeding

    def feed(self, chunk) -> "list[list]":
        """Consume one arbitrary bytes-like chunk.

        Returns the list of ``[id, length, crc32]`` events that matured while
        processing this chunk.  The call is non-blocking and may be fed
        byte-by-byte; an event is emitted exactly at the final byte of its
        complete legal boundary.
        """

        raw = coerce_bytes(chunk)
        if self._broken:
            raise RuntimeError("MimeBoundaryParser is in a failed state; use a new instance")
        if not raw:
            return []

        events: "list[list]" = []
        data: bytes = raw
        iterations = 0
        while data:
            iterations += 1
            if iterations > 1_000_000:  # pragma: no cover - loop guard
                raise RuntimeError("parser phase loop failed to make progress")
            if self._phase == _PHASE_PREAMBLE:
                data, new_events = self._feed_preamble(data)
            elif self._phase == _PHASE_HEADERS:
                data, new_events = self._feed_headers(data)
            elif self._phase == _PHASE_BODY:
                data, new_events = self._feed_body(data)
            else:  # _PHASE_DONE: trailing epilogue bytes are ignored.
                data = b""
                new_events = []
            if new_events:
                events.extend(new_events)
        return events

    # ------------------------------------------------------------- preamble phase

    def _feed_preamble(self, data: bytes):
        buf = bytes(self._pre) + data
        if len(buf) < len(PREAMBLE_LINE):
            if not PREAMBLE_LINE.startswith(buf):
                self._fail("stream does not start with the --MIX boundary line")
            self._pre = bytearray(buf)
            return b"", []
        if buf[:len(PREAMBLE_LINE)] != PREAMBLE_LINE:
            self._fail("stream must begin with the legal '--MIX\\r\\n' preamble")
        rest = buf[len(PREAMBLE_LINE):]
        self._pre = bytearray()
        self._phase = _PHASE_HEADERS
        self._h_reset()
        return rest, []

    # -------------------------------------------------------------- header phase

    def _h_reset(self) -> None:
        self._h_line = bytearray()
        self._h_after_cr = False

    def _feed_headers(self, data: bytes):
        """Consume header lines until the blank line ending the header block.

        CR, LF and CRLF are all accepted as line terminators; a CR split at a
        chunk boundary is remembered via ``_h_after_cr``.  Returns the
        unconsumed suffix (the first body bytes) and any events (never any).
        """

        i = 0
        n = len(data)
        while i < n:
            b = data[i]

            if self._h_after_cr:
                self._h_after_cr = False
                if b == 0x0A:  # LF completes a CRLF line ending.
                    self._end_header_line()
                    i += 1
                    if self._phase == _PHASE_BODY:
                        return data[i:], []
                    continue
                # A lone CR already terminated the previous line; process it
                # now and let the current byte start the next line.
                self._end_header_line()
                if self._phase == _PHASE_BODY:
                    # The blank header terminator ended with a lone CR; the
                    # current byte is the first body byte.
                    return data[i:], []
                # Fall through to process ``b`` as the first byte of a line.

            if b == 0x0D:  # CR: possibly the first half of CRLF.
                self._h_after_cr = True
                i += 1
            elif b == 0x0A:  # Lone LF terminates the current line.
                self._end_header_line()
                i += 1
                if self._phase == _PHASE_BODY:
                    return data[i:], []
            else:
                self._h_line.append(b)
                if len(self._h_line) > _MAX_HEADER_LINE:
                    self._fail(f"header line exceeds {_MAX_HEADER_LINE} bytes")
                i += 1

        return b"", []

    def _end_header_line(self) -> None:
        line = bytes(self._h_line)
        self._h_line.clear()
        if not line:
            # Empty line closes the header block -> body phase.
            self._phase = _PHASE_BODY
            self._crc = 0
            self._blen = 0
            self._hold = b""
            return
        name, sep, value = line.partition(b":")
        if sep:
            if value[:1] == b" ":
                value = value[1:]  # strip exactly one optional leading space
            if name.strip().lower() == b"id":
                self._id = _coerce_id(value.strip(b" \t"))

    # ----------------------------------------------------------------- body phase

    def _feed_body(self, data: bytes):
        # ``_hold`` is never CRC-committed yet; concatenating it with the new
        # chunk reconstructs the contiguous tail of this part's body input.
        buf = self._hold + data
        found = _locate_boundary(buf)

        if found is None:
            # No complete legal boundary: commit everything except the last
            # _BODY_HOLD_KEEP bytes, which may be the prefix of a boundary
            # that completes in a later chunk.
            keep = min(len(buf), _BODY_HOLD_KEEP)
            commit_len = len(buf) - keep
            if commit_len:
                self._crc = zlib.crc32(buf[:commit_len], self._crc) & 0xFFFFFFFF
                self._blen += commit_len
            self._hold = buf[commit_len:]
            return b"", []

        start, end, is_closing = found

        # Bytes before the boundary start are the final uncommitted body tail.
        if start:
            self._crc = zlib.crc32(buf[:start], self._crc) & 0xFFFFFFFF
            self._blen += start

        if self._id is None:
            self._fail("a legal boundary arrived before any ID header")

        event = [self._id, self._blen, self._crc & 0xFFFFFFFF]

        # Reset per-part accumulators BEFORE handing the suffix to the next
        # phase; the published event is the only record of this segment.
        self._crc = 0
        self._blen = 0
        self._hold = b""
        self._id = None

        if is_closing:
            self._phase = _PHASE_DONE
        else:
            self._phase = _PHASE_HEADERS
            self._h_reset()
        return buf[end:], [event]

    # ------------------------------------------------------------- error handling

    def _fail(self, message: str):
        self._broken = True
        raise ProtocolError(message)

    # ----------------------------------------------------------------- recovery

    def snapshot(self) -> bytes:
        """Serialise all state needed to continue this parser.

        The blob is self-contained and checksummed.  Its length is asserted to
        be at most :data:`STATE_LIMIT` (512) bytes; for the task's streams it
        is routinely below 64 bytes even at a cut inside a split boundary.
        """

        if self._broken:
            raise RuntimeError("cannot snapshot a parser in failed state")

        p = bytearray()
        p.append(self._phase)
        p.append(_FLAG_HEADER_AFTER_CR if self._h_after_cr else 0)
        _put_u16(p, bytes(self._pre))
        _put_u16(p, bytes(self._h_line))
        _put_u16(p, self._hold)

        if self._id is None:
            p.append(0)  # no id yet
        elif isinstance(self._id, int):
            p.append(1)  # numeric id (fixture events use ints)
            _put_varint(p, self._id)
        else:
            raw_id = self._id.encode("utf-8", "surrogateescape")
            p.append(2)  # arbitrary string id
            _put_u16(p, raw_id)

        # body byte count as uint64, running CRC32 as uint32 (big-endian).
        p += struct.pack(">QI", self._blen & 0xFFFFFFFFFFFFFFFF, self._crc & 0xFFFFFFFF)

        framed = MAGIC + bytes([VERSION]) + bytes(p)
        blob = framed + struct.pack(">I", zlib.crc32(framed) & 0xFFFFFFFF)
        if len(blob) > STATE_LIMIT:
            raise StateTooLarge(
                f"recovery blob is {len(blob)} bytes, over the {STATE_LIMIT}-byte limit"
            )
        return bytes(blob)

    @classmethod
    def restore(cls, blob) -> "MimeBoundaryParser":
        """Rebuild a parser from a :meth:`snapshot` blob alone."""

        raw = coerce_bytes(blob)
        if len(raw) < len(MAGIC) + 1 + 4:
            raise StateError("state blob is too short")
        if raw[:len(MAGIC)] != MAGIC:
            raise StateError("bad state magic")
        version = raw[len(MAGIC)]
        if version != VERSION:
            raise StateError(f"unsupported state version {version}")

        framed = raw[:-4]
        (stored_crc,) = struct.unpack(">I", raw[-4:])
        if (zlib.crc32(framed) & 0xFFFFFFFF) != stored_crc:
            raise StateError("state blob checksum mismatch")

        reader = _Reader(raw[len(MAGIC) + 1:-4])
        phase = reader.u8()
        if phase > _PHASE_DONE:
            raise StateError("unknown parser phase")
        flags = reader.u8()
        if flags & ~_FLAG_HEADER_AFTER_CR:
            raise StateError("unsupported state flags")

        pre = reader.u16_field()
        h_line = reader.u16_field()
        hold = reader.u16_field()
        id_kind = reader.u8()
        if id_kind == 0:
            restored_id = None
        elif id_kind == 1:
            restored_id = reader.varint()
        elif id_kind == 2:
            restored_id = reader.u16_field().decode("utf-8", "surrogateescape")
        else:
            raise StateError(f"unknown id kind {id_kind}")

        blen, crc = struct.unpack(">QI", reader.take(12))
        reader.expect_end()

        if len(pre) > len(PREAMBLE_LINE):
            raise StateError("invalid preamble tail in state")
        if len(h_line) > _MAX_HEADER_LINE:
            raise StateError("header line over cap in state")
        if len(hold) > _BODY_HOLD_KEEP:
            raise StateError("body hold exceeds the bounded suffix")

        parser = cls()
        parser._phase = phase
        parser._broken = False
        parser._h_after_cr = bool(flags & _FLAG_HEADER_AFTER_CR)
        parser._pre = bytearray(pre)
        parser._h_line = bytearray(h_line)
        parser._hold = hold
        parser._id = restored_id
        parser._blen = blen
        parser._crc = crc & 0xFFFFFFFF
        return parser

    def __repr__(self) -> str:  # debugging aid
        return (
            f"MimeBoundaryParser(phase={self.phase!r}, id={self._id!r}, "
            f"body_len={self._blen}, crc={self._crc:08x}, hold={self._hold!r})"
        )


# ------------------------------------------------------------------- convenience


def parse_stream(data) -> "list[list]":
    """Parse a complete bytes-like stream in one call; return all events."""

    return MimeBoundaryParser().feed(data)


def iter_events(chunks):
    """Yield events from any iterable of arbitrary byte chunks."""

    parser = MimeBoundaryParser()
    for chunk in chunks:
        yield from parser.feed(chunk)
