"""Push parser for the P08 wire format.

Wire format (as produced by ``P08.py`` and described in ``question.json``):

  * a stream of JSON arrays, each holding JSON objects;
  * block comments ``/* ... */`` are allowed *between array items* and *at
    the start of* an array -- and they may contain ``[]{}()``, quotes and
    slashes;
  * inside an object, ``/*``, ``//``, ``}`` ``]`` etc. inside a *string* are
    plain text (string escapes are honoured);
  * objects may nest objects/arrays (e.g. ``{"meta": [{}, [2]]}``).

The consumer wants exactly two kinds of events:

  * ``["row", id, text]``  -- emitted the moment the top-level object's
    closing ``}`` byte has been received (it must NOT wait for the group's
    ``]``);
  * ``["end"]``            -- emitted the moment the array's closing ``]``
    byte has been received.

``feed(chunk)`` returns ``[(byte_position, event), ...]`` where
``byte_position`` is the one-based cumulative count of bytes received up to
and including the byte that completed the event.  The result is identical
for every chunking of the stream, and idle feeds (``feed(b"")``) neither emit
events nor change any later event.

Only the Python 3.11 standard library is used.
"""

from __future__ import annotations

import json
import re

__all__ = ["Parser", "WireError", "parse_all", "ROW", "END"]

ROW = "row"
END = "end"

_WS = b" \t\r\n"
_LBRACE = 0x7B  # {
_RBRACE = 0x7D  # }
_LBRACKET = 0x5B  # [
_RBRACKET = 0x5D  # ]
_QUOTE = 0x22  # "
_BACKSLASH = 0x5C  # \
_SLASH = 0x2F  # /
_STAR = 0x2A  # *
_COMMA = 0x2C  # ,
_NEEDLE = b"*/"

# Next byte that changes state while inside an object but outside a string.
# A backslash outside a string is invalid JSON; it is left in the buffer so
# that ``json.loads`` reports it.
_STRUCT = re.compile(rb'["{}/[\]]')
# Next byte that ends a plain run inside a string: an unescaped quote or the
# start of an escape sequence.
_STR = re.compile(rb'["\\]')


class WireError(ValueError):
    """Raised when the byte stream violates the wire format."""

    def __init__(self, message: str, position: int):
        super().__init__(f"{message} at byte {position}")
        self.position = position


class Parser:
    """Incremental parser: push bytes in, pull completed events out."""

    __slots__ = (
        "total",
        "state",
        "stack",
        "buf",
        "in_str",
        "esc",
        "in_comment",
        "prev_star",
        "pending_slash",
    )

    def __init__(self) -> None:
        # Number of bytes accepted so far (comments and whitespace included).
        self.total = 0
        # "top": between arrays; "arr": inside an array, between items;
        # "obj": inside a (possibly nested) object.
        self.state = "top"
        # Bracket stack while inside an object; entries are _LBRACE/_LBRACKET.
        self.stack: list[int] = []
        # Raw bytes of the top-level object currently being assembled.
        self.buf = bytearray()
        self.in_str = False
        self.esc = False
        self.in_comment = False
        self.prev_star = False
        self.pending_slash = False

    # ------------------------------------------------------------------ API

    def feed(self, data: bytes | bytearray | memoryview | str):
        """Consume one chunk; return the events completed inside it.

        Each item is ``(position, event)`` with a one-based cumulative byte
        position.  Events appear in wire order and all of them are returned
        from the call that consumed their triggering byte.
        """
        if isinstance(data, str):
            data = data.encode("utf-8")
        elif not isinstance(data, (bytes, bytearray)):
            data = bytes(data)

        out: list = []
        n = len(data)
        i = 0
        base = self.total

        while i < n:
            if self.in_comment:
                i = self._skip_comment(data, i)
                continue
            if self.pending_slash:
                if data[i] != _STAR:
                    raise WireError("stray '/' outside a string", base + i + 1)
                self.pending_slash = False
                self.in_comment = True
                self.prev_star = False
                i += 1
                continue
            if self.state == "obj":
                i = self._obj(data, i, out, base)
            elif self.state == "top":
                i = self._top(data, i, out, base)
            else:
                i = self._arr(data, i, out, base)

        self.total = base + n
        return out

    def finish(self) -> None:
        """Assert the stream ended on a clean array boundary."""
        if self.state != "top":
            raise WireError("truncated stream: array not closed", self.total)
        if self.in_comment or self.prev_star or self.pending_slash:
            raise WireError("truncated stream: unterminated comment", self.total)

    @property
    def bytes_received(self) -> int:
        return self.total

    # ---------------------------------------------------------- state scans

    def _skip_comment(self, data, i: int) -> int:
        """Skip comment bytes; return the index just past ``*/`` or ``n``."""
        n = len(data)
        if not self.prev_star:
            j = data.find(_NEEDLE, i)
            if j < 0:
                if n > i and data[n - 1] == _STAR:
                    self.prev_star = True
                return n
            self.in_comment = False
            self.prev_star = False
            return j + 2
        while i < n:
            b = data[i]
            i += 1
            if b == _SLASH:
                self.in_comment = False
                self.prev_star = False
                return i
            # ``**`` keeps the star flag set, any other byte clears it.
            if b != _STAR:
                self.prev_star = False
                # No embedded ``*/`` is possible past this point in this chunk.
                j = data.find(_NEEDLE, i)
                if j < 0:
                    if n > i and data[n - 1] == _STAR:
                        self.prev_star = True
                    return n
                self.in_comment = False
                return j + 2
        # Reaching the end while still holding a star: ``*`` may precede ``/``
        # in the next chunk.
        self.prev_star = True
        return n

    def _top(self, data, i: int, out: list, base: int) -> int:
        """Between arrays: whitespace, comments, then ``[``."""
        n = len(data)
        while i < n:
            b = data[i]
            if b in _WS:
                i += 1
                continue
            if b == _SLASH:
                if i + 1 < n:
                    if data[i + 1] != _STAR:
                        raise WireError("stray '/' outside a string", base + i + 2)
                    self.in_comment = True
                    self.prev_star = False
                    return i + 2
                self.pending_slash = True
                return i + 1
            if b == _LBRACKET:
                self.state = "arr"
                return i + 1
            raise WireError("expected the start of an array", base + i + 1)
        return n

    def _arr(self, data, i: int, out: list, base: int) -> int:
        """Inside an array, between items."""
        n = len(data)
        while i < n:
            b = data[i]
            if b in _WS:
                i += 1
                continue
            if b == _SLASH:
                if i + 1 < n:
                    if data[i + 1] != _STAR:
                        raise WireError("stray '/' outside a string", base + i + 2)
                    self.in_comment = True
                    self.prev_star = False
                    return i + 2
                self.pending_slash = True
                return i + 1
            if b == _COMMA:
                i += 1
                continue
            if b == _LBRACE:
                self.state = "obj"
                self.stack = [_LBRACE]
                self.buf = bytearray(b"{")
                self.in_str = False
                self.esc = False
                return i + 1
            if b == _RBRACKET:
                self.state = "top"
                out.append((base + i + 1, [END]))
                return i + 1
            raise WireError("unexpected byte between array items", base + i + 1)
        return n

    def _obj(self, data, i: int, out: list, base: int) -> int:
        """Inside a top-level object (possibly with nested containers)."""
        n = len(data)
        buf = self.buf
        stack = self.stack
        while i < n:
            if self.in_str:
                if self.esc:
                    buf.append(data[i])
                    self.esc = False
                    i += 1
                    continue
                j = _STR.search(data, i)
                if j is None:
                    buf += data[i:]
                    return n
                j = j.start()
                buf += data[i:j]
                if data[j] == _QUOTE:
                    self.in_str = False
                    buf.append(_QUOTE)
                    i = j + 1
                elif j + 1 < n:
                    buf.append(_BACKSLASH)
                    buf.append(data[j + 1])
                    i = j + 2
                else:  # escape split across chunks
                    buf.append(_BACKSLASH)
                    self.esc = True
                    return n
                continue

            j = _STRUCT.search(data, i)
            if j is None:
                buf += data[i:]
                return n
            j = j.start()
            b = data[j]
            if b == _SLASH:
                buf += data[i:j]
                if j + 1 < n:
                    if data[j + 1] != _STAR:
                        raise WireError("stray '/' outside a string", base + j + 2)
                    # A block comment inside an object is outside the contract,
                    # but skipping it keeps the parse correct either way.
                    self.in_comment = True
                    self.prev_star = False
                    return j + 2
                self.pending_slash = True
                return j + 1

            buf += data[i:j]
            if b == _QUOTE:
                self.in_str = True
                buf.append(_QUOTE)
                i = j + 1
                continue
            if b == _LBRACE or b == _LBRACKET:
                stack.append(b)
                buf.append(b)
                i = j + 1
                continue
            if b == _RBRACE:
                if not stack or stack[-1] != _LBRACE:
                    raise WireError("unbalanced '}' inside object", base + j + 1)
                stack.pop()
                buf.append(b)
                i = j + 1
                if not stack:
                    out.append((base + i, self._finish_object(base + i)))
                    self.state = "arr"
                    self.buf = bytearray()
                    return i
                continue
            # b == _RBRACKET
            if not stack or stack[-1] != _LBRACKET:
                raise WireError("unbalanced ']' inside object", base + j + 1)
            stack.pop()
            buf.append(b)
            i = j + 1
        return n

    def _finish_object(self, position: int) -> list:
        try:
            obj = json.loads(self.buf.decode("utf-8"))
        except UnicodeDecodeError as exc:
            raise WireError(f"object is not valid UTF-8 ({exc})", position) from None
        except json.JSONDecodeError as exc:
            raise WireError(f"object is not valid JSON ({exc})", position) from None
        if not isinstance(obj, dict):
            raise WireError("array item is not a JSON object", position)
        try:
            row_id = obj["id"]
            text = obj["text"]
        except KeyError as exc:
            raise WireError(f"object lacks required field {exc}", position) from None
        if isinstance(row_id, bool) or not isinstance(row_id, int):
            raise WireError("object 'id' is not an integer", position)
        if not isinstance(text, str):
            raise WireError("object 'text' is not a string", position)
        return [ROW, row_id, text]


def parse_all(data) -> list:
    """Convenience helper: parse a complete stream in one shot.

    Equivalent to feeding the whole payload in a single chunk; provided for
    callers that already hold the full byte stream.  Streaming callers should
    drive :class:`Parser` directly.
    """
    parser = Parser()
    events = parser.feed(data)
    parser.finish()
    return events
