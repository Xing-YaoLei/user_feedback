"""Incremental reader for a record-separator framed JSON stream.

Wire format
-----------
The stream is a sequence of records.  A record begins at a record separator
(RS, 0x1E) and carries exactly one JSON text.  A record is *published* only
once the text parses as a complete JSON value **and** the newline that ends
the record has arrived.  Newlines that belong to the text (pretty-printed
indentation) never finish anything.

If another RS arrives while a record is still open, the unfinished text is
dropped and an ``aborted`` event is emitted for the logical position of the
item that would have followed.  Only publishing an item advances the index.

The reader is fully incremental: ``feed()`` accepts arbitrary byte chunks and
returns every event that became mature while consuming that chunk.  It also
exposes a resume payload of at most 256 bytes, so a fresh instance (possibly
reading a different file descriptor) can continue without replaying events
already handed downstream.

Events are ``["item", value]`` and ``["aborted", index]`` lists, matching the
shape the generator publishes.
"""

from __future__ import annotations

import json
import struct
import zlib

RS = 0x1E            # record separator: starts a record, displaces an open one
NL = 0x0A            # newline that terminates a record
_WS = frozenset(b" \t\r\n")

_QUOTE = 0x22
_BACKSLASH = 0x5C
_OPEN_BRACE = 0x7B
_CLOSE_BRACE = 0x7D
_OPEN_BRACKET = 0x5B
_CLOSE_BRACKET = 0x5D

_MAGIC = b"RSJ1"
_HEADER = struct.Struct(">4sBBIH")   # magic, flags, depth, index, payload length
_HEADER_SIZE = _HEADER.size
RESUME_LIMIT = 256
_MAX_PAYLOAD = RESUME_LIMIT - _HEADER_SIZE
_MAX_INFLATED = 1 << 20
_MAX_DEPTH = 255

_F_IN_RECORD = 0x01
_F_IN_STRING = 0x02
_F_ESCAPED = 0x04
_F_ZBUF = 0x40
_ALL_FLAGS = 0x47


class ResumeError(ValueError):
    """Raised when a resume payload is malformed or from another version."""


class ResumeTooLarge(ValueError):
    """Raised when the open record cannot fit inside the resume budget."""


class RecordStream:
    """Streaming parser for RS-framed JSON texts."""

    __slots__ = (
        "index",
        "_in_record",
        "_in_string",
        "_escaped",
        "_depth",
        "_buf",
    )

    def __init__(self) -> None:
        self.index = 0            # items published so far; aborts do not move it
        self._in_record = False   # an RS opened a record and it is still pending
        self._in_string = False   # inside a JSON string literal
        self._escaped = False     # the previous byte was a string backslash
        self._depth = 0           # bracket nesting of the open record
        self._buf = bytearray()   # raw bytes of the open record

    # -- state helpers ---------------------------------------------------

    def _reset_record(self) -> None:
        self._in_record = False
        self._in_string = False
        self._escaped = False
        self._depth = 0
        self._buf.clear()

    def _has_text(self) -> bool:
        return any(b not in _WS for b in self._buf)

    # -- feeding ---------------------------------------------------------

    def feed(self, data) -> list:
        """Consume bytes; return the events that matured in this chunk."""
        events: list = []
        for byte in bytes(data):
            if byte == RS:
                # A separator always starts a new text, so a record that is
                # still open was never finished: announce the abort for the
                # position that was never published, then start over.
                if self._in_record and self._has_text():
                    events.append(["aborted", self.index])
                self._reset_record()
                self._in_record = True
                continue

            if not self._in_record:
                continue  # bytes outside a record belong to nothing

            self._buf.append(byte)

            if self._in_string:
                if self._escaped:
                    self._escaped = False
                elif byte == _BACKSLASH:
                    self._escaped = True
                elif byte == _QUOTE:
                    self._in_string = False
                continue

            if byte == _QUOTE:
                self._in_string = True
                continue

            if byte == _OPEN_BRACE or byte == _OPEN_BRACKET:
                self._depth += 1
                continue
            if byte == _CLOSE_BRACE or byte == _CLOSE_BRACKET:
                if self._depth > 0:
                    self._depth -= 1
                continue

            if byte != NL or self._depth != 0:
                continue

            # A newline outside a string, once every bracket is balanced, is
            # the only place a record can end.  It settles the record only if
            # what precedes it parses as one JSON value; indentation newlines
            # leave the text incomplete and the reader keeps waiting.
            try:
                # json.loads rejects trailing data, so a partial or padded
                # text simply fails here and nothing is published.
                value = json.loads(bytes(self._buf))
            except ValueError:
                continue
            events.append(["item", value])
            self.index += 1
            self._reset_record()
        return events

    # -- introspection ---------------------------------------------------

    def pending(self) -> bool:
        """True while a record is open, i.e. the stream may still be growing."""
        return self._in_record

    def resume_blob(self) -> bytes:
        """Serialise every bit of state needed to continue this stream."""
        flags = 0
        if self._in_record:
            flags |= _F_IN_RECORD
        if self._in_string:
            flags |= _F_IN_STRING
        if self._escaped:
            flags |= _F_ESCAPED

        payload = bytes(self._buf)
        if len(payload) > _MAX_PAYLOAD:
            packed = zlib.compress(payload, 9)
            if len(packed) <= _MAX_PAYLOAD:
                payload = packed
                flags |= _F_ZBUF
            else:
                raise ResumeTooLarge(
                    "open record holds %d bytes; resume budget allows %d"
                    % (len(payload), _MAX_PAYLOAD)
                )
        if len(payload) > 0xFFFF:
            raise ResumeTooLarge("resume payload does not fit its length field")
        if self._depth > _MAX_DEPTH:
            raise ResumeTooLarge("open record nests deeper than the resume format")
        return _HEADER.pack(_MAGIC, flags, self._depth, self.index, len(payload)) + payload

    @classmethod
    def from_resume(cls, blob: bytes) -> "RecordStream":
        blob = bytes(blob)
        if len(blob) < _HEADER_SIZE:
            raise ResumeError("resume payload shorter than its header")
        magic, flags, depth, index, payload_len = _HEADER.unpack_from(blob)
        if magic != _MAGIC:
            raise ResumeError("bad resume magic")
        if flags & ~_ALL_FLAGS:
            raise ResumeError("unknown resume flags")
        if len(blob) != _HEADER_SIZE + payload_len:
            raise ResumeError("resume payload length mismatch")
        if payload_len > _MAX_PAYLOAD:
            raise ResumeError("resume payload exceeds budget")

        payload = blob[_HEADER_SIZE:]
        if flags & _F_ZBUF:
            inflater = zlib.decompressobj()
            try:
                payload = inflater.decompress(payload, _MAX_INFLATED)
            except zlib.error as exc:
                raise ResumeError("corrupt compressed resume payload") from exc
            if not inflater.eof or inflater.unconsumed_tail or inflater.unused_data:
                raise ResumeError("compressed resume payload is incomplete")

        obj = cls()
        obj.index = index
        obj._in_record = bool(flags & _F_IN_RECORD)
        obj._in_string = bool(flags & _F_IN_STRING)
        obj._escaped = bool(flags & _F_ESCAPED)
        obj._depth = depth
        obj._buf = bytearray(payload)

        if not obj._in_record and (obj._buf or obj._in_string or obj._escaped or depth):
            raise ResumeError("idle reader must not carry open-record state")
        if obj._in_string and not obj._in_record:
            raise ResumeError("string state without an open record")
        return obj


def iter_events(chunks) -> list:
    """Convenience helper: drive a reader over an iterable of byte chunks."""
    stream = RecordStream()
    events: list = []
    for chunk in chunks:
        events.extend(stream.feed(chunk))
    return events
