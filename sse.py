"""Incremental, byte-resumable Server-Sent Events (SSE) parser.

Implements the behaviour described in AI-018:

* ``:`` comment lines may appear anywhere (including before the data lines)
  and are ignored;
* an event may carry several ``data:`` lines; their values are joined with
  ``"\\n"`` to form the event body;
* a blank line closes (dispatches) the current event;
* an event without a new, valid ``id:`` line reuses the last valid event id;
* ``CR``, ``LF`` and ``CRLF`` are all line terminators.  A ``CR`` that ends a
  chunk is remembered in ``_after_cr`` so a following ``LF`` is swallowed
  instead of being read as a second, empty line.  This is what removes the
  classic "pause between CR and LF" defects: a phantom empty event, or the
  loss of the last (still unterminated) body line;
* every closed event is returned by :meth:`SseParser.feed` immediately while
  the stream is still open -- nothing is held back until EOF;
* :meth:`SseParser.snapshot` serialises the entire parsing state into at most
  :data:`MAX_STATE_BYTES` (256) bytes and :meth:`SseParser.restore` rebuilds
  an identical parser from that blob alone.  Because dispatch only happens on
  a *fresh* blank line, events published before the snapshot are never
  published again after a restore.

The serialised state holds exactly what is needed to continue parsing:
the carried-over event id, the bytes of the in-progress body and its line
count, the in-progress ``event:`` type, the unterminated tail of the current
line, and the ``after-CR`` flag.
"""

from __future__ import annotations

import struct
import zlib

__all__ = [
    "Event",
    "SseParser",
    "StateError",
    "StateTooLarge",
    "MAX_STATE_BYTES",
    "parse_bytes",
    "parse_pairs",
    "iter_events",
]

#: Hard upper bound for one serialised recovery blob (public contract).
MAX_STATE_BYTES = 256

_MAGIC = b"SSE1"
_ENC_RAW = 0
_ENC_ZLIB = 1
_FLAG_AFTER_CR = 0x01

_LF = 0x0A
_CR = 0x0D
_COLON = 0x3A
_MAX_FIELD = 0xFFFF


class StateError(ValueError):
    """Raised when a recovery blob is malformed or corrupted."""


class StateTooLarge(ValueError):
    """Raised when the complete parsing state cannot fit in 256 bytes."""


class Event:
    """A dispatched SSE event.

    ``id`` is the last valid event id (carried over when the event had no
    ``id`` line), ``data`` is the ``"\\n"``-joined body and ``etype`` is the
    optional ``event:`` type (``""`` when absent).

    Equality and hashing deliberately ignore ``etype``: an ``Event`` compares
    equal to the fixture's ``[id, body]`` pair (in either operand order), so
    the published sequence can be checked item by item against the generator.
    """

    __slots__ = ("id", "data", "etype")

    def __init__(self, id: str = "", data: str = "", etype: str = "") -> None:
        self.id = id
        self.data = data
        self.etype = etype

    def as_tuple(self) -> "tuple[str, str]":
        """Return the fixture-style ``(id, body)`` pair."""

        return (self.id, self.data)

    def __eq__(self, other) -> bool:
        if isinstance(other, Event):
            return self.id == other.id and self.data == other.data
        if isinstance(other, (tuple, list)) and len(other) == 2:
            return self.id == other[0] and self.data == other[1]
        return NotImplemented

    def __ne__(self, other) -> bool:
        eq = self.__eq__(other)
        if eq is NotImplemented:
            return eq
        return not eq

    def __hash__(self) -> int:
        return hash((self.id, self.data))

    def __iter__(self):
        # tuple(event) -> (id, data); handy for sequence comparisons.
        return iter((self.id, self.data))

    def __repr__(self) -> str:
        if self.etype:
            return f"Event(id={self.id!r}, data={self.data!r}, etype={self.etype!r})"
        return f"Event(id={self.id!r}, data={self.data!r})"


# ------------------------------------------------------------------ helpers


def _to_bytes(text) -> bytes:
    if isinstance(text, bytes):
        return text
    if not isinstance(text, str):
        raise TypeError("event id must be str or bytes")
    return text.encode("utf-8", "surrogateescape")


def _to_str(raw: bytes) -> str:
    return raw.decode("utf-8", "surrogateescape")


def _coerce(chunk) -> bytes:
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


def _put(buf: bytearray, raw: bytes) -> None:
    if len(raw) > _MAX_FIELD:
        raise StateTooLarge("a single state field exceeds 65535 bytes")
    buf += struct.pack(">H", len(raw))
    buf += raw


def _get(blob: bytes, pos: int) -> "tuple[bytes, int]":
    if pos + 2 > len(blob):
        raise StateError("truncated state blob")
    (size,) = struct.unpack_from(">H", blob, pos)
    pos += 2
    if pos + size > len(blob):
        raise StateError("truncated state blob")
    return blob[pos : pos + size], pos + size


class SseParser:
    """Incremental SSE parser whose complete state fits in 256 bytes."""

    __slots__ = ("_last_id", "_data", "_data_count", "_etype", "_partial", "_after_cr")

    def __init__(self, last_event_id: str = "") -> None:
        self._last_id: bytes = _to_bytes(last_event_id)
        self._data = bytearray()  # body values, joined with b"\n"
        self._data_count = 0
        self._etype: bytes = b""
        self._partial = bytearray()  # bytes of the current, still-open line
        self._after_cr = False

    # ------------------------------------------------------------------ API

    @property
    def last_event_id(self) -> str:
        """The id the next id-less event would carry."""

        return _to_str(self._last_id)

    @property
    def pending_body(self) -> bytes:
        """Body bytes accumulated for the not-yet-closed event."""

        return bytes(self._data)

    @property
    def pending_line(self) -> bytes:
        """Bytes of the current line that has not been terminated yet."""

        return bytes(self._partial)

    @property
    def after_cr(self) -> bool:
        """Whether the previous byte was a lone ``CR`` awaiting a possible ``LF``."""

        return self._after_cr

    def feed(self, chunk) -> "list[Event]":
        """Consume one arbitrary byte chunk and return the newly closed events.

        The call never blocks and never waits for more input: an event is
        returned at the very byte that terminates its blank line, so a paused
        upstream cannot hide an event whose closing bytes have already
        arrived.
        """

        raw = _coerce(chunk)
        out: "list[Event]" = []
        if not raw:
            return out

        n = len(raw)
        i = 0
        while i < n:
            if self._after_cr:
                self._after_cr = False
                if raw[i] == _LF:
                    # The LF half of a CRLF pair: same terminator, swallow it.
                    i += 1
                    continue
                # Not an LF: fall through and treat raw[i] as a normal byte.
            j_lf = raw.find(b"\n", i)
            j_cr = raw.find(b"\r", i)
            if j_lf == -1:
                j = j_cr
            elif j_cr == -1:
                j = j_lf
            else:
                j = j_lf if j_lf < j_cr else j_cr
            if j == -1:
                self._partial += raw[i:]
                break
            self._partial += raw[i:j]
            event = self._end_line()
            if event is not None:
                out.append(event)
            if raw[j] == _CR:
                self._after_cr = True
            i = j + 1
        return out

    def close(self) -> "list[Event]":
        """Finish the stream.

        Per the SSE specification an event is only dispatched by a blank
        line; any bytes of a trailing, never-terminated event are discarded.
        The fixture stream always closes its last event, so this never hides
        a body line that was actually followed by a blank line.  Returns an
        empty list.
        """

        self._partial.clear()
        self._after_cr = False
        return []

    # -------------------------------------------------------------- parsing

    def _end_line(self) -> "Event | None":
        line = bytes(self._partial)
        self._partial.clear()
        return self._consume_line(line)

    def _consume_line(self, line: bytes) -> "Event | None":
        if not line:
            return self._dispatch()
        if line[0] == _COLON:  # comment line -- ignored wherever it appears
            return None
        name, sep, value = line.partition(b":")
        if sep and value[:1] == b" ":
            value = value[1:]  # strip exactly one leading space
        if name == b"data":
            if self._data_count:
                self._data.append(_LF)
            self._data += value
            self._data_count += 1
        elif name == b"id":
            # A new, *valid* id replaces the carried one.  An empty value or
            # one containing NUL is not a valid new id, so the last valid id
            # is retained ("no new id -> reuse the last valid id").
            if value and b"\x00" not in value:
                self._last_id = value
        elif name == b"event":
            self._etype = value
        # "retry" and unknown fields are ignored.
        return None

    def _dispatch(self) -> "Event | None":
        if not self._data_count:
            # Blank line without body: no event.  This also makes the two
            # halves of a CRLF blank line harmless.
            self._etype = b""
            return None
        event = Event(_to_str(self._last_id), _to_str(bytes(self._data)), _to_str(self._etype))
        self._data.clear()
        self._data_count = 0
        self._etype = b""
        return event

    # ------------------------------------------------------------ recovery

    def snapshot(self) -> bytes:
        """Serialise the complete parsing state into ``<= 256`` bytes.

        The blob is self-contained: feeding only ``blob`` plus the remaining
        input to :meth:`SseParser.restore` reproduces exactly the events the
        original parser would have produced, continuing ids, bodies and
        ordering, and never re-publishing an already-published event.
        """

        payload = bytearray()
        payload.append(_FLAG_AFTER_CR if self._after_cr else 0)
        _put(payload, self._last_id)
        payload += struct.pack(">H", self._data_count)
        _put(payload, bytes(self._data))
        _put(payload, self._etype)
        _put(payload, bytes(self._partial))
        return _pack(payload)

    @classmethod
    def restore(cls, blob) -> "SseParser":
        """Rebuild a parser from :meth:`snapshot` output."""

        raw = _coerce(blob)
        payload = _unpack(raw)
        if len(payload) < 3:
            raise StateError("truncated state payload")
        flags = payload[0]
        if flags & ~_FLAG_AFTER_CR:
            raise StateError("unsupported state flags")
        parser = cls()
        pos = 1
        parser._last_id, pos = _get(payload, pos)
        if pos + 2 > len(payload):
            raise StateError("truncated state payload")
        (count,) = struct.unpack_from(">H", payload, pos)
        pos += 2
        data, pos = _get(payload, pos)
        parser._etype, pos = _get(payload, pos)
        partial, pos = _get(payload, pos)
        if pos != len(payload):
            raise StateError("trailing bytes in state payload")
        if count == 0:
            if data:
                raise StateError("body bytes without body lines")
        elif data.count(b"\n") + 1 != count:
            raise StateError("body line count does not match body bytes")
        parser._data = bytearray(data)
        parser._data_count = count
        parser._partial = bytearray(partial)
        parser._after_cr = bool(flags & _FLAG_AFTER_CR)
        return parser

    def __repr__(self) -> str:  # pragma: no cover - debugging aid
        return (
            f"SseParser(last_event_id={self.last_event_id!r}, "
            f"lines={self._data_count}, body={bytes(self._data)!r}, "
            f"partial={bytes(self._partial)!r}, after_cr={self._after_cr})"
        )


def _pack(payload: bytearray) -> bytes:
    """Add magic + encoding + CRC; compress only when raw would exceed the cap."""

    raw_body = bytes(payload)
    framed_raw = _MAGIC + bytes([_ENC_RAW]) + raw_body
    blob = framed_raw + struct.pack(">I", zlib.crc32(framed_raw))
    if len(blob) <= MAX_STATE_BYTES:
        return blob
    framed_z = _MAGIC + bytes([_ENC_ZLIB]) + zlib.compress(raw_body, 9)
    blob_z = framed_z + struct.pack(">I", zlib.crc32(framed_z))
    if len(blob_z) <= MAX_STATE_BYTES:
        return blob_z
    raise StateTooLarge(
        f"parsing state needs {min(len(blob), len(blob_z))} bytes, "
        f"over the {MAX_STATE_BYTES}-byte cap"
    )


def _unpack(blob: bytes) -> bytes:
    if len(blob) < len(_MAGIC) + 1 + 4:
        raise StateError("state blob is too short")
    if blob[:4] != _MAGIC:
        raise StateError("bad state magic")
    encoding = blob[4]
    framed, crc_bytes = blob[:-4], blob[-4:]
    if zlib.crc32(framed) != struct.unpack(">I", crc_bytes)[0]:
        raise StateError("state checksum mismatch")
    body = blob[5:-4]
    if encoding == _ENC_RAW:
        return body
    if encoding == _ENC_ZLIB:
        try:
            return zlib.decompress(body)
        except zlib.error as exc:
            raise StateError("corrupt compressed state") from exc
    raise StateError(f"unknown state encoding {encoding}")


# ---------------------------------------------------------------- helpers


def iter_events(chunks, last_event_id: str = ""):
    """Yield the events closed by an iterable of byte chunks."""

    parser = SseParser(last_event_id)
    for chunk in chunks:
        yield from parser.feed(chunk)


def parse_bytes(data, last_event_id: str = "") -> "list[Event]":
    """Parse a complete byte string in one go."""

    return SseParser(last_event_id).feed(data)


def parse_pairs(data, last_event_id: str = "") -> "list[tuple[str, str]]":
    """Parse a complete byte string into fixture-style ``(id, body)`` pairs."""

    return [e.as_tuple() for e in parse_bytes(data, last_event_id)]
