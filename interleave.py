"""AI-019 -- incremental demultiplexer for interleaved tool-call arguments.

Wire protocol
-------------
The stream is a sequence of newline terminated outer JSON messages::

    [channel, kind, payload]\\n

``channel`` is an int, ``kind`` is one of ``"open"``, ``"more"``, ``"seal"``
and ``payload`` is a *fragment* of the inner argument, which is itself a JSON
document.  Fragments of two channels are interleaved arbitrarily; a channel
number may be reused once its previous generation has been sealed.  The seal
order of the two channels is not fixed.  When a ``seal`` message has been
consumed the complete argument of that generation is parsed and published as
``[channel, parsed_argument]``, while the other channel keeps waiting.

Because valid JSON strings may never contain a raw newline byte, splitting the
outer layer on ``b"\\n"`` is exact: a newline can only occur between messages.

Recovery
--------
``snapshot()`` returns a self contained, deterministic byte blob (at most
``MAX_RECOVERY_BYTES`` bytes) holding *all* state needed to resume parsing:
the raw bytes of the partially received outer line (they may stop in the middle
of a multi-byte UTF-8 sequence) plus the accumulated inner fragments of every
channel that is currently open.  ``restore(blob)`` rebuilds an equivalent
parser.  Events already published by the old instance are kept by the
downstream and are never produced again because restored state only describes
bytes that have *not* matured into an event yet.
"""

from __future__ import annotations

import base64
import json
import zlib

__all__ = [
    "StreamDemux",
    "DemuxError",
    "MAX_RECOVERY_BYTES",
    "RECOVERY_MAGIC",
]

MAX_RECOVERY_BYTES = 512
RECOVERY_MAGIC = b"IDM1"

_KINDS = frozenset(("open", "more", "seal"))


class DemuxError(ValueError):
    """Raised when the outer stream violates the wire protocol."""


def _b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii")


def _unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text.encode("ascii"))


def _frag_bytes(text: str) -> bytes:
    """Encode fragment text losslessly, including lone surrogates.

    ``json.loads`` can hand back strings with unpaired surrogate code points
    (``"\\ud800"``); plain UTF-8 cannot encode those, so fall back to
    ``surrogatepass`` -- the round trip through ``_frag_text`` restores them
    exactly.
    """
    try:
        return text.encode("utf-8")
    except UnicodeEncodeError:
        return text.encode("utf-8", "surrogatepass")


def _frag_text(raw: bytes) -> str:
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return raw.decode("utf-8", "surrogatepass")


class StreamDemux:
    """Push parser: feed arbitrary byte chunks, receive matured events."""

    __slots__ = ("_buf", "_acc", "_closed")

    def __init__(self) -> None:
        # Raw bytes of the incomplete outer line (never decoded yet, so a
        # split inside a multi-byte character is harmless).
        self._buf = bytearray()
        # channel -> list of inner fragment strings for the open generation.
        self._acc: dict[int, list[str]] = {}
        self._closed = False

    # -- feeding ---------------------------------------------------------

    def feed(self, data: bytes) -> list:
        """Consume ``data`` and return the events that matured because of it.

        Events are returned in stream order.  Bytes that do not yet complete a
        ``seal`` message stay buffered, so a stalled upstream never delays an
        already mature event nor forces an immature one out.
        """
        if self._closed:
            raise DemuxError("feed() after finish()")
        if isinstance(data, str):
            raise TypeError("feed() expects bytes, not str")
        if not data:
            return []

        events: list = []
        buf = self._buf
        buf.extend(data)

        start = 0
        try:
            while True:
                nl = buf.find(b"\n", start)
                if nl < 0:
                    break
                line = bytes(buf[start:nl])
                start = nl + 1  # consume before handling: a bad line must not
                self._handle_line(line, events)  # be re-parsed on the next feed
        finally:
            # Keep only bytes not yet consumed, even when a line raises: the
            # caller cannot rewind the connection, so replaying them later
            # would double-publish.
            if start:
                del buf[:start]
        return events

    def finish(self) -> list:
        """Mark end of input and release a final unterminated line.

        A complete outer message that merely lacks its trailing newline is
        processed normally.  A trailing fragment that does not parse as JSON
        is a message that never fully arrived and is dropped: input ended
        inside a message, so nothing about it ever matured.
        """
        if self._closed:
            return []
        self._closed = True
        events: list = []
        if self._buf:
            raw = bytes(self._buf)
            self._buf.clear()
            if raw.strip():
                try:
                    msg = json.loads(raw)
                except Exception:  # noqa: BLE001 - truncated tail, not an error
                    msg = None
                if msg is not None:
                    self._apply_message(msg, events)
        return events

    # -- protocol --------------------------------------------------------

    def _handle_line(self, raw: bytes, events: list) -> None:
        if not raw.strip():
            return  # tolerate blank separator lines
        try:
            msg = json.loads(raw)
        except Exception as exc:  # noqa: BLE001 - re-raise as protocol error
            raise DemuxError(f"invalid outer JSON line {raw!r}: {exc}") from exc
        self._apply_message(msg, events)

    def _apply_message(self, msg, events: list) -> None:
        if not isinstance(msg, list) or len(msg) != 3:
            raise DemuxError(f"outer message must be [channel, kind, payload]: {msg!r}")

        channel, kind, payload = msg
        if isinstance(channel, bool) or not isinstance(channel, int):
            raise DemuxError(f"channel must be an int, got {channel!r}")
        if not isinstance(kind, str) or kind not in _KINDS:
            raise DemuxError(f"unknown kind {kind!r}")
        if not isinstance(payload, str):
            raise DemuxError(f"payload must be a JSON string, got {type(payload).__name__}")

        if kind == "open":
            # A fresh generation starts. Normally the previous one was already
            # popped by its seal, so this merely installs the new fragment
            # list; assigning (rather than appending) also guarantees a reused
            # channel can never inherit stale fragments from an abandoned
            # generation.
            self._acc[channel] = [payload]
        elif kind == "more":
            # setdefault keeps a stray "more" (no preceding "open") usable:
            # the fragment is simply the start of this generation's text.
            self._acc.setdefault(channel, []).append(payload)
        else:  # seal
            fragments = self._acc.pop(channel, [])
            text = "".join(fragments) + payload
            if not text:
                raise DemuxError(f"seal on channel {channel} without argument")
            try:
                argument = json.loads(text)
            except Exception as exc:  # noqa: BLE001
                raise DemuxError(
                    f"inner argument of channel {channel} is not valid JSON: {exc}"
                ) from exc
            events.append([channel, argument])

    # -- recovery --------------------------------------------------------

    def snapshot(self) -> bytes:
        """Return a deterministic recovery blob (<= MAX_RECOVERY_BYTES)."""
        state = {
            "v": 1,
            "b": _b64(bytes(self._buf)),
            "c": [[ch, _b64(_frag_bytes("".join(frags)))]
                  for ch, frags in sorted(self._acc.items())],
        }
        raw = json.dumps(state, separators=(",", ":"), sort_keys=True).encode("utf-8")
        payload = RECOVERY_MAGIC + base64.urlsafe_b64encode(zlib.compress(raw, 9))
        if len(payload) > MAX_RECOVERY_BYTES:
            raise DemuxError(
                f"recovery blob is {len(payload)} bytes, budget is {MAX_RECOVERY_BYTES}"
            )
        return payload

    @classmethod
    def restore(cls, payload) -> "StreamDemux":
        """Rebuild a parser from a blob produced by :meth:`snapshot`."""
        if isinstance(payload, str):
            payload = payload.encode("ascii")
        if not isinstance(payload, (bytes, bytearray, memoryview)):
            raise TypeError("restore() expects bytes or an ASCII str")
        payload = bytes(payload)
        if not payload.startswith(RECOVERY_MAGIC):
            raise DemuxError("bad recovery magic")
        try:
            raw = zlib.decompress(base64.urlsafe_b64decode(payload[len(RECOVERY_MAGIC):]))
            state = json.loads(raw)
        except Exception as exc:  # noqa: BLE001
            raise DemuxError(f"corrupt recovery blob: {exc}") from exc
        if state.get("v") != 1:
            raise DemuxError(f"unsupported recovery version {state.get('v')!r}")

        self = cls()
        self._buf = bytearray(_unb64(state["b"]))
        acc: dict[int, list[str]] = {}
        for ch, text in state["c"]:
            acc[int(ch)] = [_frag_text(_unb64(text))]
        self._acc = acc
        return self

    # -- introspection (tests / diagnostics) -----------------------------

    def pending_bytes(self) -> bytes:
        """Raw bytes of the not-yet-complete outer line (diagnostics)."""
        return bytes(self._buf)

    def open_channels(self) -> tuple:
        """Channels with an unsealed generation, sorted (diagnostics)."""
        return tuple(sorted(self._acc))

    def __repr__(self) -> str:  # pragma: no cover - cosmetics
        return (f"StreamDemux(pending={len(self._buf)}B, "
                f"open={list(self.open_channels())}, closed={self._closed})")
