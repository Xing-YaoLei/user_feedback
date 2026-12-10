"""Streaming annotation reader for namespaced XML.

The reader consumes XML as an arbitrary sequence of byte chunks and produces
one event ``[namespace_uri, decoded_text]`` per text-bearing leaf element as
soon as that element's end tag has been completely received.  Nothing is held
back until the document (root) element closes, and no event is produced before
its end tag is complete.

Namespace handling follows XML Namespaces: ``xmlns`` / ``xmlns:prefix``
declarations are scoped to the element carrying them and its descendants.  A
nested group may therefore rebind a prefix; leaving the group restores the
outer binding.

Resumption
----------
:meth:`AnnotationReader.snapshot` serialises the complete parser state (open
element stack, each element's in-scope declarations, partially accumulated
character data and any partially received markup) into an opaque ``bytes`` blob
of at most :data:`MAX_RESUME_BYTES` bytes.  :meth:`AnnotationReader.restore`
builds a fresh reader that continues from exactly that byte position.  Events
already returned by the previous reader are not stored in the blob and are
therefore never re-emitted.

Only the Python standard library is used.
"""

from __future__ import annotations

import re
import zlib
from typing import Iterable, Iterator, List

MAX_RESUME_BYTES = 256

XML_NS = "http://www.w3.org/XML/1998/namespace"
_SNAPSHOT_MAGIC = b"AS1"

_ENTITY_RE = re.compile(r"&(?:(#x[0-9A-Fa-f]+)|(#\d+)|(lt|gt|amp|apos|quot));")
_NAMED_ENTITIES = {"lt": "<", "gt": ">", "amp": "&", "apos": "'", "quot": '"'}


def decode_entities(text: str) -> str:
    """Decode the five predefined XML entities plus numeric character refs.

    Substitution is single pass, so ``&amp;lt;`` yields the literal ``&lt;``
    rather than ``<``.  Unknown entity names are left untouched.
    """

    def replace(match: "re.Match[str]") -> str:
        hex_digits, dec_digits, named = match.groups()
        if named is not None:
            return _NAMED_ENTITIES[named]
        if hex_digits is not None:
            return chr(int(hex_digits[2:], 16))
        return chr(int(dec_digits[1:]))

    return _ENTITY_RE.sub(replace, text)


_MARKERS = (b"<!--", b"<![CDATA[", b"<?")


def _incomplete_marker(buf: bytes) -> bool:
    """True if ``buf`` is a proper prefix of a multi-byte markup marker.

    Such a buffer must not be interpreted yet: a following chunk could turn it
    into a comment / CDATA / processing instruction, whose body may contain
    ``>`` that must not be treated as a tag terminator.
    """
    return any(marker.startswith(buf) and len(buf) < len(marker) for marker in _MARKERS)


def _find_decl_end(buf: bytes, start: int = 2) -> int:
    """Index of the ``>`` ending a ``<!...>`` declaration, skipping the
    internal subset ``[...]`` and quoted literals; -1 if not yet received."""
    quote = 0
    depth = 0
    i = start
    n = len(buf)
    while i < n:
        b = buf[i]
        if quote:
            if b == quote:
                quote = 0
        elif b == 0x22 or b == 0x27:
            quote = b
        elif b == 0x5B:  # [
            depth += 1
        elif b == 0x5D:  # ]
            if depth:
                depth -= 1
        elif b == 0x3E and depth == 0:  # >
            return i
        i += 1
    return -1


def _find_tag_end(buf: bytes, start: int = 1) -> int:
    """Index of the ``>`` terminating a start tag, or -1 if not yet received.

    A ``>`` inside a quoted attribute value does not terminate the tag.
    """
    quote = 0
    i = start
    n = len(buf)
    while i < n:
        b = buf[i]
        if quote:
            if b == quote:
                quote = 0
        elif b == 0x22 or b == 0x27:  # " or '
            quote = b
        elif b == 0x3E:  # >
            return i
        i += 1
    return -1


def _put_uvarint(out: bytearray, n: int) -> None:
    while True:
        b = n & 0x7F
        n >>= 7
        if n:
            out.append(b | 0x80)
        else:
            out.append(b)
            return


def _put_bytes(out: bytearray, raw: bytes) -> None:
    _put_uvarint(out, len(raw))
    out += raw


class AnnotationReader:
    """Incremental reader; call :meth:`feed` for every chunk of bytes."""

    __slots__ = ("buf", "stack", "_closed")

    def __init__(self) -> None:
        # Bytes of the current markup token not yet fully received.  By
        # invariant this is empty or starts with b"<"; character data is moved
        # into the current element frame as soon as it is seen.
        self.buf = b""
        # Open elements, outermost first.  Frame keys:
        #   name     -- qualified name as written
        #   ns       -- namespace URI resolved at start-tag time
        #   decls    -- xmlns declarations introduced by this element
        #   children -- number of direct child elements started
        #   text     -- list of [bytearray, decode_entities_flag] segments
        self.stack: List[dict] = []
        self._closed = False

    # -- input ---------------------------------------------------------

    def feed(self, data) -> List[list]:
        """Consume ``data``; return the events that matured inside it.

        The list may be empty.  It never contains an event whose end tag has
        not been completely received, and it contains every event whose end tag
        has been completely received by the end of the call.  It does not
        depend on what (if anything) arrives later.
        """
        if self._closed:
            raise ValueError("reader is closed")
        if not isinstance(data, (bytes, bytearray, memoryview)):
            raise TypeError("feed() expects a bytes-like object")
        self.buf += bytes(data)
        events: List[list] = []

        while True:
            i = self.buf.find(b"<")
            if i < 0:
                if self.buf:
                    self._append_text(self.buf, decode=True)
                    self.buf = b""
                break
            if i:
                self._append_text(self.buf[:i], decode=True)
                self.buf = self.buf[i:]

            buf = self.buf
            if _incomplete_marker(buf):
                break
            if buf.startswith(b"</"):
                j = buf.find(b">")
                if j < 0:
                    break
                tag = bytes(buf[: j + 1])
                self.buf = buf[j + 1 :]
                event = self._end_tag(tag)
                if event is not None:
                    events.append(event)
                continue
            if buf.startswith(b"<!--"):
                j = buf.find(b"-->")
                if j < 0:
                    break
                self.buf = buf[j + 3 :]
                continue
            if buf.startswith(b"<![CDATA["):
                j = buf.find(b"]]>")
                if j < 0:
                    break
                self._append_text(bytes(buf[9:j]), decode=False)
                self.buf = buf[j + 3 :]
                continue
            if buf.startswith(b"<?"):
                j = buf.find(b"?>")
                if j < 0:
                    break
                self.buf = buf[j + 2 :]
                continue
            if buf.startswith(b"<!") or len(buf) == 1:
                # DOCTYPE / declarations, or a lone "<" still being received:
                # both wait for the closing ">" at the top of the next round.
                j = _find_decl_end(buf)
                if j < 0:
                    break
                self.buf = buf[j + 1 :]
                continue

            j = _find_tag_end(buf)
            if j < 0:
                break
            tag = bytes(buf[: j + 1])
            self.buf = buf[j + 1 :]
            event = self._start_tag(tag)
            if event is not None:
                events.append(event)

        return events

    def finish(self) -> List[list]:
        """Close the input and return any remaining events.

        An incomplete entry stays un-emitted: its end tag never arrived, so it
        has not matured.  Well-formed input yields nothing here.
        """
        self._closed = True
        return []

    close = finish

    # -- text ----------------------------------------------------------

    def _append_text(self, raw: bytes, decode: bool) -> None:
        if not raw or not self.stack:
            # Character data outside the root element belongs to no entry.
            return
        segments = self.stack[-1]["text"]
        if segments and segments[-1][1] == decode:
            segments[-1][0].extend(raw)
        else:
            segments.append([bytearray(raw), decode])

    @staticmethod
    def _frame_text(frame: dict) -> str:
        chunks = []
        for raw, decode in frame["text"]:
            value = bytes(raw).decode("utf-8")
            if decode:
                value = decode_entities(value)
            chunks.append(value)
        return "".join(chunks)

    # -- markup --------------------------------------------------------

    @staticmethod
    def _parse_attributes(source: str, pos: int):
        """Parse ``name="value"`` pairs starting at ``pos``."""
        attrs = []
        n = len(source)
        while pos < n:
            while pos < n and source[pos].isspace():
                pos += 1
            if pos >= n:
                break
            start = pos
            while pos < n and not source[pos].isspace() and source[pos] != "=":
                pos += 1
            name = source[start:pos]
            while pos < n and source[pos].isspace():
                pos += 1
            value = ""
            if pos < n and source[pos] == "=":
                pos += 1
                while pos < n and source[pos].isspace():
                    pos += 1
                if pos < n and source[pos] in "\"'":
                    quote = source[pos]
                    pos += 1
                    end = source.find(quote, pos)
                    if end < 0:
                        end = n
                    value = source[pos:end]
                    pos = end + 1
                else:
                    start = pos
                    while pos < n and not source[pos].isspace():
                        pos += 1
                    value = source[start:pos]
            attrs.append((name, decode_entities(value)))
        return attrs

    def _lookup(self, prefix: str):
        for frame in reversed(self.stack):
            decls = frame["decls"]
            if prefix in decls:
                return decls[prefix]
        return None

    def _resolve_element(self, name: str) -> str:
        if ":" in name:
            prefix = name.split(":", 1)[0]
            if prefix == "xml":
                return XML_NS
            uri = self._lookup(prefix)
            return "" if uri is None else uri
        uri = self._lookup("")
        return "" if uri is None else uri

    def _start_tag(self, tag: bytes) -> None:
        body = tag[1:-1]
        self_closing = body.endswith(b"/")
        if self_closing:
            body = body[:-1]
        source = body.decode("utf-8")

        n = len(source)
        pos = 0
        while pos < n and not source[pos].isspace() and source[pos] not in "/>":
            pos += 1
        name = source[:pos]
        attrs = self._parse_attributes(source, pos)

        decls = {}
        for attr_name, attr_value in attrs:
            if attr_name == "xmlns":
                decls[""] = attr_value
            elif attr_name.startswith("xmlns:"):
                decls[attr_name[6:]] = attr_value

        if self.stack:
            self.stack[-1]["children"] += 1

        frame = {"name": name, "ns": "", "decls": decls, "children": 0, "text": []}
        self.stack.append(frame)
        frame["ns"] = self._resolve_element(name)

        if self_closing:
            # Self-closing elements carry no character data, hence no event.
            self.stack.pop()
        return None

    def _end_tag(self, tag: bytes):
        if not self.stack:
            return None
        frame = self.stack.pop()  # well-formed input: innermost element closes
        if frame["children"] or not frame["text"]:
            return None
        text = self._frame_text(frame)
        if text == "":
            return None
        return [frame["ns"], text]

    # -- resume --------------------------------------------------------

    def snapshot(self) -> bytes:
        """Return the complete resumable state as opaque bytes (<=256)."""
        raw = bytearray(_SNAPSHOT_MAGIC)
        _put_bytes(raw, self.buf)
        _put_uvarint(raw, len(self.stack))
        for frame in self.stack:
            _put_bytes(raw, frame["name"].encode("utf-8"))
            _put_bytes(raw, frame["ns"].encode("utf-8"))
            _put_uvarint(raw, frame["children"])
            segments = frame["text"]
            _put_uvarint(raw, len(segments))
            for segment, decode in segments:
                raw.append(1 if decode else 0)
                _put_bytes(raw, bytes(segment))
            decls = frame["decls"]
            _put_uvarint(raw, len(decls))
            for prefix, uri in decls.items():
                _put_bytes(raw, prefix.encode("utf-8"))
                _put_bytes(raw, uri.encode("utf-8"))
        blob = zlib.compress(bytes(raw), 9)
        if len(blob) > MAX_RESUME_BYTES:
            raise RuntimeError(
                "resume state is %d bytes, over the %d byte limit"
                % (len(blob), MAX_RESUME_BYTES)
            )
        return blob

    @classmethod
    def restore(cls, blob: bytes) -> "AnnotationReader":
        """Rebuild a reader from :meth:`snapshot` output."""
        if not isinstance(blob, (bytes, bytearray, memoryview)):
            raise TypeError("restore() expects a bytes-like object")
        data = zlib.decompress(bytes(blob))
        if data[:3] != _SNAPSHOT_MAGIC:
            raise ValueError("not an annotation reader snapshot")
        reader = cls()
        pos = 3

        def read_uvarint() -> int:
            nonlocal pos
            value = 0
            shift = 0
            while True:
                byte = data[pos]
                pos += 1
                value |= (byte & 0x7F) << shift
                if not byte & 0x80:
                    return value
                shift += 7

        def read_bytes() -> bytes:
            nonlocal pos
            size = read_uvarint()
            value = data[pos : pos + size]
            pos += size
            return bytes(value)

        reader.buf = read_bytes()
        stack = []
        for _ in range(read_uvarint()):
            name = read_bytes().decode("utf-8")
            ns = read_bytes().decode("utf-8")
            children = read_uvarint()
            segments = []
            for _ in range(read_uvarint()):
                decode = data[pos] == 1
                pos += 1
                segments.append([bytearray(read_bytes()), decode])
            decls = {}
            for _ in range(read_uvarint()):
                prefix = read_bytes().decode("utf-8")
                decls[prefix] = read_bytes().decode("utf-8")
            stack.append(
                {
                    "name": name,
                    "ns": ns,
                    "decls": decls,
                    "children": children,
                    "text": segments,
                }
            )
        reader.stack = stack
        return reader


def iter_events(chunks: Iterable[bytes]) -> Iterator[list]:
    """Feed ``chunks`` in order and yield every event as it matures."""
    reader = AnnotationReader()
    for chunk in chunks:
        yield from reader.feed(chunk)
    yield from reader.finish()
