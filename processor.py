"""Streaming draft / rewind / commit processor for AI-030.

Wire format (one JSON array per line, ``\\n`` terminated, UTF-8)::

    [channel, "draft",  text]     append *text* to channel's uncommitted draft
    [channel, "rewind", n]        drop the last *n* code points of the draft
    [channel, "commit", n]        publish the first *n* code points of the draft
    [channel, "close",  0]        forget the channel's remaining draft

Semantics
---------
* Draft, rewind and commit lengths are counted in **Unicode code points**,
  never in bytes.
* A commit consumes from the front of whatever draft is left *at that
  moment*; a second commit in the same round therefore consumes the
  remainder.
* Only commit produces caller-visible data: a ``[channel, text]`` event.
  It is produced as soon as the complete commit line has arrived -- no
  look-ahead, no waiting for later input.
* Channels are fully independent; one channel can never consume another
  channel's draft.
* Input may be split at *any* byte: inside a multi-byte UTF-8 sequence,
  inside a JSON string, or anywhere in the record separator.  Bytes are
  buffered raw and a line is decoded only when its terminating ``\\n``
  is present, so a partial code point is never decoded.
* ``snapshot()`` serialises the complete parser state (pending raw bytes
  plus every non-empty channel draft) into a compact, checksummed byte
  string.  A fresh instance restored from that blob and given only the
  remaining input continues exactly where the old one stopped and never
  re-publishes an already committed prefix.  For the streams built from
  ``fixture.py`` (including the eight-wave chain) a snapshot stays well
  below the 512-byte budget; a limit can be enforced explicitly.

The module has no dependencies outside the Python 3.11 standard library.
"""

from __future__ import annotations

import json
import zlib
from typing import Dict, List, Optional, Union

__all__ = [
    "DraftProcessor",
    "ProtocolError",
    "STATE_LIMIT",
    "MAGIC",
]

#: Public budget for one serialised recovery blob (bytes).
STATE_LIMIT = 512

MAGIC = b"DKP1"
_VERSION = 1

_FLAG_FINISHED = 0x01
_FLAG_FAILED = 0x02


class ProtocolError(ValueError):
    """Raised when the byte stream does not follow the wire protocol."""


# ---------------------------------------------------------------------------
# small helpers
# ---------------------------------------------------------------------------

def _encode_uvarint(n: int) -> bytes:
    if n < 0:
        raise ValueError("uvarint needs a non-negative value")
    out = bytearray()
    while True:
        byte = n & 0x7F
        n >>= 7
        if n:
            out.append(byte | 0x80)
        else:
            out.append(byte)
            return bytes(out)


def _zigzag(n: int) -> int:
    return (n << 1) if n >= 0 else ((-n << 1) - 1)


def _unzigzag(u: int) -> int:
    return (u >> 1) if (u & 1) == 0 else -((u + 1) >> 1)


def _normalize_codepoints(text: str) -> str:
    """Merge UTF-16 surrogate pairs that arrived as JSON ``\\uXXXX`` escapes.

    ``fixture.py`` emits raw UTF-8 (``ensure_ascii=False``), where an emoji is
    already one Python code point.  A producer using ``ensure_ascii=True``
    would send a surrogate pair; JSON decodes that into two code points and
    code-point counting would be off by one.  Normalise only when needed.
    """
    for ch in text:
        if "\ud800" <= ch <= "\udfff":
            try:
                merged = text.encode("utf-16", "surrogatepass").decode(
                    "utf-16", "surrogatepass"
                )
            except UnicodeError as exc:
                raise ProtocolError(
                    "invalid UTF-16 surrogate sequence in message text"
                ) from exc
            for out_ch in merged:
                if "\ud800" <= out_ch <= "\udfff":
                    # an unpaired surrogate is not a Unicode code point, so it
                    # could never be counted or re-encoded faithfully
                    raise ProtocolError(
                        "unpaired UTF-16 surrogate in message text"
                    )
            return merged
    return text


def _require_count(value: object, op: str) -> int:
    if not isinstance(value, int) or isinstance(value, bool):
        raise ProtocolError(f"{op}: count must be an integer, got {value!r}")
    if value < 0:
        raise ProtocolError(f"{op}: count must be non-negative, got {value}")
    return value


class _Reader:
    """Bounds-checked cursor over a snapshot body."""

    __slots__ = ("buf", "pos")

    def __init__(self, buf: bytes, pos: int = 0) -> None:
        self.buf = buf
        self.pos = pos

    def take(self, n: int) -> bytes:
        if n < 0 or self.pos + n > len(self.buf):
            raise ProtocolError("truncated recovery state")
        out = self.buf[self.pos:self.pos + n]
        self.pos += n
        return out

    def uvarint(self) -> int:
        result = 0
        shift = 0
        while True:
            if self.pos >= len(self.buf):
                raise ProtocolError("truncated recovery state (varint)")
            byte = self.buf[self.pos]
            self.pos += 1
            result |= (byte & 0x7F) << shift
            if not byte & 0x80:
                return result
            shift += 7
            if shift > 63:
                raise ProtocolError("recovery state has an over-long varint")


# ---------------------------------------------------------------------------
# processor
# ---------------------------------------------------------------------------

class DraftProcessor:
    """Incremental parser/emitter with a tiny serialisable recovery state."""

    def __init__(self) -> None:
        self._drafts: Dict[int, str] = {}
        self._pending = bytearray()
        self._finished = False
        self._failed = False
        #: events produced during the current ``feed()`` before it failed
        self.recovered_events: List[list] = []

    # -- inspection ------------------------------------------------------

    @property
    def pending_bytes(self) -> bytes:
        """Raw bytes of the line that has not been terminated yet."""
        return bytes(self._pending)

    @property
    def finished(self) -> bool:
        return self._finished

    @property
    def failed(self) -> bool:
        return self._failed

    def draft(self, channel: int) -> str:
        """Current uncommitted text of *channel* (empty if none)."""
        return self._drafts.get(channel, "")

    def drafts(self) -> Dict[int, str]:
        """Copy of the non-empty channel drafts (debugging aid)."""
        return dict(self._drafts)

    def __repr__(self) -> str:  # pragma: no cover - debugging aid
        return (
            f"DraftProcessor(channels={len(self._drafts)}, "
            f"pending={len(self._pending)}, finished={self._finished}, "
            f"failed={self._failed})"
        )

    # -- incremental input ----------------------------------------------

    def feed(self, data: Union[bytes, bytearray, memoryview]) -> List[list]:
        """Consume any slice of the byte stream; return newly matured events.

        The call never blocks and never looks ahead: every event whose
        terminating newline is contained in the bytes given so far is
        returned by this same call.  ``b""`` is a valid no-op.
        """
        if self._failed:
            raise ProtocolError("processor is in a failed state")
        if self._finished:
            raise ProtocolError("processor has already been finished")
        if isinstance(data, memoryview):
            data = data.tobytes()
        if not isinstance(data, (bytes, bytearray)):
            raise TypeError("feed() expects a bytes-like object")
        if not data:
            return []

        pending = self._pending
        pending.extend(data)
        events: List[list] = []
        self.recovered_events = events
        cursor = 0
        try:
            while True:
                newline = pending.find(b"\n", cursor)
                if newline < 0:
                    break
                raw = bytes(pending[cursor:newline])
                cursor = newline + 1
                event = self._apply_line(raw)
                if event is not None:
                    events.append(event)
        except ProtocolError:
            # A record is applied atomically: on failure the events already
            # produced by this call stay available on ``recovered_events``,
            # the offending record and everything after it is dropped, and
            # the processor refuses further input.
            self._failed = True
            pending.clear()
            raise
        del pending[:cursor]
        return events

    def finish(self, strict: bool = True) -> List[list]:
        """Signal end of input.

        With ``strict=True`` (default) trailing bytes that do not form a
        complete line are an error: an incomplete message must never be
        published.  ``strict=False`` silently abandons those bytes.
        """
        if self._failed:
            raise ProtocolError("processor is in a failed state")
        if self._finished:
            return []
        if self._pending:
            if strict:
                # State is left untouched: the caller may still feed the rest
                # of the message, or call finish(strict=False) to abandon it.
                raise ProtocolError(
                    "input ended inside a message: "
                    f"{len(self._pending)} buffered byte(s)"
                )
            self._pending.clear()
        self._finished = True
        return []

    # -- record handling -------------------------------------------------

    def _apply_line(self, raw: bytes) -> Optional[list]:
        if raw.endswith(b"\r"):          # tolerate CRLF producers
            raw = raw[:-1]
        if not raw.strip():              # blank separator line
            return None

        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise ProtocolError(f"record is not valid UTF-8: {exc}") from exc
        try:
            record = json.loads(text)
        except json.JSONDecodeError as exc:
            raise ProtocolError(f"record is not valid JSON: {exc}") from exc

        if not isinstance(record, list) or len(record) != 3:
            raise ProtocolError(
                "record must be a 3-element JSON array [channel, op, arg]"
            )
        channel, op, arg = record
        if not isinstance(channel, int) or isinstance(channel, bool):
            raise ProtocolError(f"channel must be an integer, got {channel!r}")
        if not isinstance(op, str):
            raise ProtocolError(f"op must be a string, got {op!r}")

        if op == "draft":
            if not isinstance(arg, str):
                raise ProtocolError("draft: text must be a string")
            arg = _normalize_codepoints(arg)
            self._drafts[channel] = self._drafts.get(channel, "") + arg
            return None

        if op == "rewind":
            count = _require_count(arg, "rewind")
            draft = self._drafts.get(channel, "")
            if count >= len(draft):
                self._drafts.pop(channel, None)
            else:
                self._drafts[channel] = draft[:len(draft) - count]
            return None

        if op == "commit":
            count = _require_count(arg, "commit")
            draft = self._drafts.get(channel, "")
            if count > len(draft):
                raise ProtocolError(
                    f"channel {channel}: commit {count} exceeds the "
                    f"{len(draft)} code point(s) left in the draft"
                )
            committed = draft[:count]
            rest = draft[count:]
            if rest:
                self._drafts[channel] = rest
            else:
                self._drafts.pop(channel, None)
            return [channel, committed]

        if op == "close":
            _require_count(arg, "close")
            self._drafts.pop(channel, None)
            return None

        raise ProtocolError(f"unknown op {op!r}")

    # -- recovery state --------------------------------------------------

    def snapshot(self, limit: Optional[int] = None) -> bytes:
        """Serialise the full parser state into one self-contained blob.

        The blob carries the pending raw line bytes and every non-empty
        channel draft (UTF-8) plus a CRC32.  Nothing about already published
        events is needed to resume, which is exactly why they cannot be
        republished.  If *limit* is given, a larger blob raises
        :class:`ProtocolError` instead of being returned.
        """
        body = bytearray()
        body += MAGIC
        body.append(_VERSION)
        flags = 0
        if self._finished:
            flags |= _FLAG_FINISHED
        if self._failed:
            flags |= _FLAG_FAILED
        body.append(flags)

        body += _encode_uvarint(len(self._pending))
        body += self._pending

        entries = sorted(
            (channel, draft)
            for channel, draft in self._drafts.items()
            if draft
        )
        body += _encode_uvarint(len(entries))
        for channel, draft in entries:
            encoded = draft.encode("utf-8", "surrogatepass")
            body += _encode_uvarint(_zigzag(channel))
            body += _encode_uvarint(len(encoded))
            body += encoded

        body += zlib.crc32(bytes(body)).to_bytes(4, "big")
        blob = bytes(body)
        if limit is not None and len(blob) > limit:
            raise ProtocolError(
                f"recovery state is {len(blob)} bytes, over the {limit}-byte limit"
            )
        return blob

    @classmethod
    def restore(cls, blob: Union[bytes, bytearray, memoryview]) -> "DraftProcessor":
        """Rebuild a processor from :meth:`snapshot` output."""
        if isinstance(blob, memoryview):
            raw = blob.tobytes()
        elif isinstance(blob, (bytes, bytearray)):
            raw = bytes(blob)
        else:
            raise TypeError("restore() expects a bytes-like object")

        if len(raw) < len(MAGIC) + 2 + 4:
            raise ProtocolError("recovery state is too short")
        body = raw[:-4]
        checksum = int.from_bytes(raw[-4:], "big")
        if zlib.crc32(body) & 0xFFFFFFFF != checksum:
            raise ProtocolError("recovery state failed its CRC check")
        if not body.startswith(MAGIC):
            raise ProtocolError("recovery state has a bad magic header")

        reader = _Reader(body, len(MAGIC))
        version = reader.take(1)[0]
        if version != _VERSION:
            raise ProtocolError(f"unsupported recovery state version {version}")
        flags = reader.take(1)[0]
        if flags & ~(_FLAG_FINISHED | _FLAG_FAILED):
            raise ProtocolError("recovery state has unknown flag bits")

        pending_len = reader.uvarint()
        pending = bytearray(reader.take(pending_len))

        count = reader.uvarint()
        if count > 1_000_000:
            raise ProtocolError("recovery state claims an absurd channel count")
        drafts: Dict[int, str] = {}
        for _ in range(count):
            channel = _unzigzag(reader.uvarint())
            if channel in drafts:
                raise ProtocolError("recovery state repeats a channel")
            size = reader.uvarint()
            encoded = bytes(reader.take(size))
            try:
                draft = encoded.decode("utf-8", "surrogatepass")
            except UnicodeDecodeError as exc:
                raise ProtocolError("recovery state draft is not valid UTF-8") from exc
            if not draft:
                raise ProtocolError("recovery state stores an empty draft")
            drafts[channel] = draft

        if reader.pos != len(body):
            raise ProtocolError("recovery state has trailing bytes")

        processor = cls()
        processor._drafts = drafts
        processor._pending = pending
        processor._finished = bool(flags & _FLAG_FINISHED)
        processor._failed = bool(flags & _FLAG_FAILED)
        return processor
