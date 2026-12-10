"""Newline-delimited JSON stream parser (AI-017).

Records arrive as an open byte stream.  Lines are separated by ``\n`` or
``\r\n``; the terminating newline is what makes a line's result *mature*, so a
call to :meth:`JSONLineStream.feed` never has to wait for a later line, for
more input, or for :meth:`close`.

Events
------
Every event is a plain list::

    ["value", <line start byte offset>, <parsed "v" member>]
    ["error", <line start byte offset>]

* ``offset`` is the absolute byte offset of the first byte of the line in the
  whole stream (never a character offset -- multibyte UTF-8 such as Chinese
  makes the two differ).
* A line that is empty or only JSON whitespace (space, tab, CR) produces no
  event at all.
* A line that cannot be decoded as UTF-8, or is not valid JSON, or is not a
  JSON object carrying the configured key (default ``"v"``), produces one
  ``error`` event -- and nothing else; the next line is parsed independently.
* A partial line at the tail of the buffer produces no event until its
  terminating newline arrives.  :meth:`close` performs an explicit EOF and
  flushes a final, unterminated non-blank line if there is one.

The class is thread-safe: a producer may ``feed`` from one thread while a
consumer uses :meth:`read_events` / :meth:`wait_events` from another, without
closing the input.  ``feed`` also returns the events that matured in that
call, and appends them to an internal queue (drained by ``read_events``), so
both push-style and pull-style consumers are supported -- use one convention
per stream to avoid double counting.
"""

from __future__ import annotations

import json
import threading
import time

__all__ = [
    "JSONLineStream",
    "parse",
    "parse_bytes",
]

# JSON whitespace as defined by RFC 8259.  A line containing only these bytes
# (after its terminator is removed) is blank and produces no event.
_JSON_WS = b" \t\r\n"


def _as_bytes(chunk):
    if isinstance(chunk, bytes):
        return chunk
    if isinstance(chunk, (bytearray, memoryview)):
        return bytes(chunk)
    raise TypeError(
        "feed() expects bytes, bytearray or memoryview, not %r"
        % (type(chunk).__name__,)
    )


class JSONLineStream:
    """Incremental parser for newline-delimited JSON records."""

    def __init__(self, key="v"):
        self._key = key
        self._buf = bytearray()      # bytes of the current (partial) line
        self._base = 0               # absolute offset of _buf[0]
        self._scan = 0               # index in _buf known to contain no b"\n"
        self._events = []            # matured, not yet drained
        self._cond = threading.Condition()
        self._closed = False
        self._nbytes = 0             # total bytes accepted

    # ------------------------------------------------------------------ API

    def feed(self, chunk):
        """Accept the next chunk of stream bytes.

        Returns the list of events that matured because of this chunk.  The
        same events are queued for :meth:`read_events`.
        """
        data = _as_bytes(chunk)
        with self._cond:
            if self._closed:
                raise ValueError("feed() on a closed stream")
            if not data:
                return []
            self._buf += data
            self._nbytes += len(data)
            start = len(self._events)
            self._process(final=False)
            new = self._events[start:]
            if new:
                self._cond.notify_all()
            return new

    def close(self):
        """Signal end of input, flush a trailing unterminated line.

        Returns the events matured by the flush.  Idempotent.
        """
        with self._cond:
            if self._closed:
                return []
            start = len(self._events)
            self._process(final=True)
            self._closed = True
            new = self._events[start:]
            self._cond.notify_all()
            return new

    def read_events(self):
        """Drain and return every matured event not yet consumed."""
        with self._cond:
            return self._drain()

    def wait_events(self, timeout=None):
        """Block until at least one event is queued (or input closes).

        Only matured events are ever returned: a pause in the middle of a
        line yields an empty list after the timeout, never a speculative
        event.  Returns the drained queue.
        """
        deadline = None if timeout is None else time.monotonic() + timeout
        with self._cond:
            while not self._events and not self._closed:
                if deadline is None:
                    self._cond.wait()
                else:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        break
                    self._cond.wait(remaining)
            return self._drain()

    @property
    def closed(self):
        return self._closed

    @property
    def bytes_received(self):
        return self._nbytes

    @property
    def pending_events(self):
        with self._cond:
            return len(self._events)

    def __enter__(self):
        return self

    def __exit__(self, *exc_info):
        self.close()
        return False

    # ------------------------------------------------------------- internals

    def _drain(self):
        events = self._events
        self._events = []
        return events

    def _process(self, final):
        buf = self._buf
        pos = 0          # start of the current unconsumed line inside buf
        scan = self._scan
        while True:
            i = buf.find(b"\n", scan)
            if i < 0:
                scan = len(buf)
                break
            self._emit_line(bytes(buf[pos:i]), self._base + pos)
            pos = i + 1
            scan = pos
        if pos:
            del buf[:pos]
            self._base += pos
            scan -= pos
        if final and buf:
            # EOF ends an unterminated final line; treat it as a line.
            self._emit_line(bytes(buf), self._base)
            self._base += len(buf)
            buf.clear()
            scan = 0
        self._scan = scan

    def _emit_line(self, raw, offset):
        # A CRLF terminator leaves the CR behind when we split on "\n".
        if raw.endswith(b"\r"):
            raw = raw[:-1]
        if not raw.strip(_JSON_WS):
            return  # blank line: no event
        try:
            record = json.loads(raw.decode("utf-8"))
        except ValueError:  # includes UnicodeDecodeError and JSONDecodeError
            self._events.append(["error", offset])
            return
        if not isinstance(record, dict) or self._key not in record:
            self._events.append(["error", offset])
            return
        self._events.append(["value", offset, record[self._key]])


def parse(chunks, key="v"):
    """Yield events from an iterable of byte chunks (input closes at the end)."""
    stream = JSONLineStream(key=key)
    for chunk in chunks:
        yield from stream.feed(chunk)
    yield from stream.close()


def parse_bytes(data, chunk_size=65536, key="v"):
    """Yield events from one bytes object, split into fixed-size chunks."""
    stream = JSONLineStream(key=key)
    for start in range(0, len(data), chunk_size):
        yield from stream.feed(data[start:start + chunk_size])
    yield from stream.close()


if __name__ == "__main__":  # small manual driver: python -I stream_parser.py < data
    import sys

    key = sys.argv[1] if len(sys.argv) > 1 else "v"
    stream = JSONLineStream(key=key)
    stdin = sys.stdin.buffer
    while True:
        chunk = stdin.read(65536)
        if not chunk:
            break
        for event in stream.feed(chunk):
            print(json.dumps(event, ensure_ascii=False))
    for event in stream.close():
        print(json.dumps(event, ensure_ascii=False))
