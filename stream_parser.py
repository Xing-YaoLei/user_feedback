"""Incremental parser for XML-transported acoustic samples (AI-021).

Wire format (as produced by ``fixture.py``)::

    <audio>
      <clip id="0">  <base64 with optional whitespace>  </clip>
      <clip id="1">  ...
    </audio>

An entry becomes visible only once its complete ``</clip>`` end marker has
arrived; at that instant the parser publishes ``[id, decoded_byte_count,
crc32]``.  Base64 characters may be split anywhere by network chunks and may be
interleaved with XML whitespace (space, tab, CR, LF), so four-character groups
are *logical*, never physical: only whole quartets are decoded and the 0..3
leftover characters are carried across chunk boundaries.  Consequently any
segmentation of the same byte stream yields the identical event sequence.

Resumability
------------
``ClipStreamParser.snapshot()`` returns a self-contained ASCII blob of at most
``MAX_SNAPSHOT_BYTES`` (256) bytes holding every piece of parse state:

* whether we are outside or inside an entry,
* the id of the entry under construction,
* the partial opening tag currently being read (outside an entry), or the
  position within the end-tag automaton (inside an entry),
* the 0..3 base64 characters that do not yet form a full quartet,
* the running CRC32 and the count of already-decoded bytes.

Decoded quartets are folded into the running CRC immediately, so no per-entry
payload history is retained and the state is O(1) in the entry length.  A parser
built with ``ClipStreamParser.from_snapshot(snapshot)`` and fed only the
*remaining* bytes continues the in-flight entry and yields exactly the checksum
an uninterrupted parse would have produced.  Events published before the snapshot
are never re-emitted.

Bounded state
-------------
Everything buffered is bounded: opening tags are capped, and inside an entry the
end marker is recognised by a small automaton so non-matching tags are dropped
as soon as they can no longer be ``</clip...>``.  Both budgets are far below
``MAX_SNAPSHOT_BYTES``; ``run_tests.py`` exercises the worst case at every byte.
"""

from __future__ import annotations

import base64
import binascii
import json
import re
import zlib

__all__ = [
    "ClipStreamParser",
    "MAX_SNAPSHOT_BYTES",
    "parse_chunks",
]

#: Hard limit on the serialized recovery state, in bytes.
MAX_SNAPSHOT_BYTES = 256

#: Budgets that keep the limit holding by construction (verified in run_tests).
#: Outside an entry the snapshot carries the partial opening tag, Base64-encoded
#: (``ceil(112/3)*4 = 152`` bytes) plus a ~46-byte skeleton.  Inside an entry it
#: carries a small integer automaton position, the id (worst-case JSON escaping
#: ``\\uXXXX``, <= 48 bytes), three base64 chars and two counters -- no tag text
#: at all.  The two cases cannot both be large: an id exists only after the
#: opening tag has been fully consumed, which also ends the long-tag phase.
MAX_TAG_BYTES = 112         # partial *opening* tag, buffered while outside
MAX_ID_JSON_BYTES = 48      # id measured as JSON-escaped text (quotes excluded)

#: XML whitespace (S production: space, tab, CR, LF).
_WS = b" \t\r\n"
_WS_BYTES = frozenset(_WS)

#: Bytes allowed in a Base64 payload (padding included).
_B64_ALPHABET = (
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZ"
    b"abcdefghijklmnopqrstuvwxyz"
    b"0123456789+/="
)

_START_CLIP = re.compile(rb"^<clip\b", re.IGNORECASE)
_ID_ATTR = re.compile(rb"""\bid\s*=\s*(?:"([^"]*)"|'([^']*)')""", re.IGNORECASE)
_ENTITY = re.compile(r"&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);")
_DECODE_ENTITIES = {"amp": "&", "lt": "<", "gt": ">", "quot": '"', "apos": "'"}

# End-marker automaton, XML-conformant and case-sensitive: ``</clip`` followed
# by optional S then ``>``.  State = how many characters of ``</clip`` matched;
# state 5 means the name is complete and S/'>' may follow; state 6 means the
# attempt is dead and we are skipping bytes until the closing '>'.
_END_NAME = b"</clip"
_ST_DEAD = 6

_OUTSIDE = 0
_INSIDE = 1


def _unescape(text: str) -> str:
    """Decode the five XML entities plus numeric character references."""
    def repl(m):
        body = m.group(1)
        if body.startswith("#x"):
            return chr(int(body[2:], 16))
        if body.startswith("#"):
            return chr(int(body[1:]))
        return _DECODE_ENTITIES[body]

    return _ENTITY.sub(repl, text)


def _json_cost(text: str) -> int:
    """Length of ``text`` as it appears inside a JSON string (ensure_ascii)."""
    return len(json.dumps(text, ensure_ascii=True)) - 2


class ClipStreamParser:
    """Chunk-feedable XML entry parser with bounded, resumable state."""

    __slots__ = (
        "_state",        # OUTSIDE / INSIDE
        "_tag",          # partial opening tag (outside, mid-tag) or b"" if none
        "_end",          # end-tag automaton position (inside, mid-tag) or -1
        "_clip_id",
        "_pend",
        "_crc",
        "_nbytes",
    )

    def __init__(self) -> None:
        self._state = _OUTSIDE
        self._tag = b""          # non-empty means "reading an opening tag"
        self._end = -1           # >= 0 means "reading a tag while inside"
        self._clip_id = ""
        self._pend = b""         # 0..3 Base64 characters carried over
        self._crc = 0
        self._nbytes = 0

    # ------------------------------------------------------------------ feed
    def feed(self, data: bytes) -> list[list]:
        """Consume more wire bytes and return any events that matured.

        Each event is ``[id: str, decoded_bytes: int, crc32: int]``.  The list
        is exactly the set of ``</clip>`` end markers completed by this call; an
        unterminated entry is never observable.
        """
        data = bytes(data)
        if not data:
            return []
        events: list[list] = []
        n = len(data)
        i = 0
        while i < n:
            if self._end >= 0:
                i = self._scan_end_tag(data, i, events)
            elif self._tag:
                j = data.find(b">", i)
                if j < 0:
                    self._extend_open_tag(data[i:])
                    break
                self._extend_open_tag(data[i : j + 1])
                i = j + 1
                self._close_open_tag(events)
            elif self._state == _OUTSIDE:
                j = data.find(b"<", i)
                if j < 0:
                    break            # character data / markup tail: ignored
                self._tag = b"<"
                i = j + 1
            else:
                j = data.find(b"<", i)
                if j < 0:
                    self._consume_payload(data, i, n)
                    break
                self._consume_payload(data, i, j)
                self._end = 1          # '<' already consumed
                i = j + 1
        return events

    # ------------------------------------------------------- end-tag automaton
    def _scan_end_tag(self, data: bytes, i: int, events: list[list]) -> int:
        """Advance through a tag seen inside an entry; return the next index."""
        n = len(data)
        state = self._end
        while i < n:
            b = data[i]
            if b == ord(">"):
                i += 1
                self._end = -1
                if state == len(_END_NAME):
                    self._flush_payload()
                    events.append(
                        [self._clip_id, self._nbytes, self._crc & 0xFFFFFFFF]
                    )
                    self._reset_entry()
                return i
            if state == _ST_DEAD:
                i += 1
                continue
            if b == 0x20 or b in _WS_BYTES:
                if state != len(_END_NAME):
                    state = _ST_DEAD
                i += 1
                continue
                state += 1
            else:
                state = _ST_DEAD
            i += 1
        self._end = state
        return i

    # --------------------------------------------------------- opening tags
    def _extend_open_tag(self, extra: bytes) -> None:
        self._tag += extra
        if len(self._tag) > MAX_TAG_BYTES:
            raise ValueError(
                "opening tag grew to %d bytes (budget %d); its id could no "
                "longer be checkpointed within %d bytes"
                % (len(self._tag), MAX_TAG_BYTES, MAX_SNAPSHOT_BYTES)
            )

    def _close_open_tag(self, events: list[list]) -> None:
        tag = self._tag
        self._tag = b""
        if not _START_CLIP.match(tag):
            return  # <audio>, </audio>, <?...?>, comments, ...
        m = _ID_ATTR.search(tag)
        if m is None:
            raise ValueError("clip start tag without an id attribute")
        raw_id = m.group(1) if m.group(1) is not None else m.group(2)
        clip_id = _unescape(raw_id.decode("utf-8"))
        if _json_cost(clip_id) > MAX_ID_JSON_BYTES:
            raise ValueError(
                "clip id %r exceeds the checkpoint budget (%d JSON bytes)"
                % (clip_id, MAX_ID_JSON_BYTES)
            )
        if tag.endswith(b"/>"):
            # Self-closing entry: complete at once with an empty payload.
            events.append([clip_id, 0, 0])
            return
        self._state = _INSIDE
        self._clip_id = clip_id
        self._pend = b""
        self._crc = 0
        self._nbytes = 0

    # --------------------------------------------------------------- payload
    def _consume_payload(self, data: bytes, start: int, end: int) -> None:
        if start >= end:
            return
        chunk = data[start:end].translate(None, _WS)
        if not chunk:
            return
        bad = chunk.translate(None, _B64_ALPHABET)
        if bad:
            raise ValueError("invalid byte(s) %r in Base64 payload" % (bad[:8],))
        if self._pend:
            chunk = self._pend + chunk
        whole = len(chunk) - (len(chunk) & 3)
        if whole:
            try:
                raw = base64.b64decode(chunk[:whole], validate=True)
            except binascii.Error as exc:  # pragma: no cover - malformed input
                raise ValueError("invalid Base64 payload") from exc
            self._crc = zlib.crc32(raw, self._crc)
            self._nbytes += len(raw)
        self._pend = chunk[whole:]

    def _flush_payload(self) -> None:
        pend = self._pend
        self._pend = b""
        if not pend:
            return
        if len(pend) == 1:
            raise ValueError("truncated Base64 payload")
        padded = pend + b"=" * (4 - len(pend))
        try:
            raw = base64.b64decode(padded, validate=True)
        except binascii.Error as exc:  # pragma: no cover - malformed input
            raise ValueError("truncated Base64 payload") from exc
        self._crc = zlib.crc32(raw, self._crc)
        self._nbytes += len(raw)

    def _reset_entry(self) -> None:
        self._state = _OUTSIDE
        self._clip_id = ""
        self._pend = b""
        self._crc = 0
        self._nbytes = 0

    # ---------------------------------------------------------------- state
    def snapshot(self) -> bytes:
        """Serialize everything needed to resume, in <= 256 bytes."""
        state: dict[str, object] = {"v": 1, "s": self._state}
        if self._tag:
            state["t"] = base64.b64encode(self._tag).decode("ascii")
        if self._end >= 0:
            state["e"] = self._end
        if self._state == _INSIDE:
            state["i"] = self._clip_id
            state["p"] = self._pend.decode("ascii")
            state["c"] = self._crc
            state["n"] = self._nbytes
        blob = json.dumps(
            state, ensure_ascii=True, separators=(",", ":"), sort_keys=True
        ).encode("ascii")
        if len(blob) > MAX_SNAPSHOT_BYTES:
            raise ValueError(
                "recovery state exceeds %d bytes (%d)"
                % (MAX_SNAPSHOT_BYTES, len(blob))
            )
        return blob

    @classmethod
    def from_snapshot(cls, blob: bytes | str) -> "ClipStreamParser":
        """Rebuild a parser from :meth:`snapshot` output."""
        text = blob if isinstance(blob, str) else bytes(blob).decode("ascii")
        state = json.loads(text)
        if state.get("v") != 1:
            raise ValueError("unsupported snapshot version")
        self = cls()
        self._state = int(state["s"])
        if self._state not in (_OUTSIDE, _INSIDE):
            raise ValueError("corrupt snapshot state")
        tag_b64 = state.get("t")
        self._tag = base64.b64decode(tag_b64) if tag_b64 else b""
        end = state.get("e")
        self._end = int(end) if end is not None else -1
        if self._state == _INSIDE:
            self._clip_id = str(state["i"])
            self._pend = str(state["p"]).encode("ascii")
            self._crc = int(state["c"])
            self._nbytes = int(state["n"])
        return self

    # ------------------------------------------------------------ accessors
    @property
    def inside_entry(self) -> bool:
        """True while an entry is still receiving bytes (diagnostics only)."""
        return self._state == _INSIDE

    @property
    def pending_id(self) -> str | None:
        """Id of the in-flight entry, or ``None``."""
        return self._clip_id if self._state == _INSIDE else None

    @property
    def snapshot_size(self) -> int:
        return len(self.snapshot())


def parse_chunks(chunks) -> list[list]:
    """Feed an iterable of byte chunks and return every event, in order."""
    parser = ClipStreamParser()
    events: list[list] = []
    for chunk in chunks:
        events.extend(parser.feed(chunk))
    return events


if __name__ == "__main__":  # minimal demo over the bundled fixture
    import os
    import sys

    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import fixture

    parser = ClipStreamParser()
    for raw, _ in fixture.fixture(13):
        for chunk in (raw[i:i + 1] for i in range(len(raw))):
            for event in parser.feed(chunk):
                print(event)
