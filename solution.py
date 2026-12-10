"""Streaming RIFF/WAVE stereo PCM frame decoder.

The decoder consumes an arbitrary chunking of a RIFF byte stream and returns
each frame the moment its fourth byte has arrived.

Public contract
---------------
``RiffPcmStreamDecoder.feed(data) -> list[list[int]]``

* ``data`` is any bytes-like object (``bytes``, ``bytearray``, ``memoryview``);
  it may be empty, a single byte, or a large block.
* The return value holds every frame that became complete **during this call**,
  in wire order, each as ``[frame_index, left, right]`` with signed 16-bit
  little-endian channel samples.
* Frame indices start at 0 at the first PCM byte of the first ``data`` chunk.
  Non-audio chunks (``JUNK``, ``fmt ``, ``LIST``, ...) and their RIFF padding
  bytes do not consume frame numbers.
* A frame is emitted in exactly the call that supplies its fourth byte.  A
  partially delivered frame is never emitted, and a completed frame is never
  held back until the enclosing ``data`` chunk ends.
* ``finish()`` marks end of input; an incomplete trailing frame is discarded.

The parser follows the RIFF chunk structure (chunk id + size, with one pad byte
after an odd-sized chunk).  The size field of the ``RIFF`` container itself is
recorded but not used to stop parsing, because live streams commonly carry a
placeholder there.  A ``data`` chunk declaring size ``0xFFFFFFFF`` is treated
as open-ended, which is the usual live-stream convention.
"""

from __future__ import annotations

import struct

__all__ = [
    "RiffFormatError",
    "RiffPcmStreamDecoder",
    "Decoder",
    "AudioStreamDecoder",
    "RiffPcmStream",
    "decode_chunks",
    "decode_bytes",
    "decode_stream",
    "decode",
    "iter_events",
    "make_decoder",
    "reset",
    "feed",
    "finish",
]

_RIFF = b"RIFF"
_WAVE = b"WAVE"
_DATA_ID = b"data"
_UNKNOWN_SIZE = 0xFFFFFFFF

# parser states
_ST_HEADER = 0    # waiting for the 12-byte RIFF/WAVE header
_ST_CHUNK = 1     # waiting for the next 8-byte chunk header
_ST_SKIP = 2      # discarding a non-audio chunk (payload + pad)
_ST_DATA = 3      # consuming PCM payload of a data chunk

_FIELD = struct.Struct("<hh")


class RiffFormatError(ValueError):
    """Raised when the stream is not a RIFF/WAVE container."""


class RiffPcmStreamDecoder:
    """Incremental RIFF/WAVE -> ``[frame_index, left, right]`` decoder."""

    def __init__(self, on_frame=None):
        self._buf = bytearray()
        self._pos = 0
        self._state = _ST_HEADER
        self._skip_left = 0
        self._data_size = 0
        self._data_left = 0          # None while an open-ended data chunk
        self._pending = bytearray()  # 0..3 bytes of an incomplete frame
        self._frame_index = 0
        self._saw_data = False
        self._closed = False
        self._on_frame = on_frame
        self.riff_size = None

    # ------------------------------------------------------------------ API

    def feed(self, data):
        """Consume ``data`` and return the frames completed by this call."""
        if self._closed:
            raise ValueError("feed() called after finish()")
        if data:
            self._buf += data
        out = []
        self._parse(out)
        self._trim()
        return out

    def finish(self):
        """Mark end of input.  No event is created by finishing alone."""
        if self._closed:
            return []
        self._closed = True
        self._pending.clear()
        return []

    close = finish
    feed_eof = finish

    # ``push`` reads more naturally for socket-style callers.
    push = feed

    # ------------------------------------------------------------ properties

    @property
    def frame_count(self):
        """Number of frames emitted so far (also the next frame index)."""
        return self._frame_index

    @property
    def saw_data_chunk(self):
        """True once a ``data`` chunk header has been parsed."""
        return self._saw_data

    @property
    def closed(self):
        return self._closed

    @property
    def done(self):
        """True once ``finish()`` was called: no further event can appear."""
        return self._closed

    # --------------------------------------------------------------- parser

    def _parse(self, out):
        buf = self._buf
        pos = self._pos
        n = len(buf)
        while True:
            state = self._state
            if state == _ST_HEADER:
                if n - pos < 12:
                    break
                if bytes(buf[pos:pos + 4]) != _RIFF:
                    raise RiffFormatError(
                        "expected RIFF header, got %r" % bytes(buf[pos:pos + 4])
                    )
                if bytes(buf[pos + 8:pos + 12]) != _WAVE:
                    raise RiffFormatError(
                        "expected WAVE form, got %r" % bytes(buf[pos + 8:pos + 12])
                    )
                self.riff_size = int.from_bytes(buf[pos + 4:pos + 8], "little")
                pos += 12
                self._state = _ST_CHUNK

            elif state == _ST_CHUNK:
                if n - pos < 8:
                    break
                chunk_id = bytes(buf[pos:pos + 4])
                size = int.from_bytes(buf[pos + 4:pos + 8], "little")
                pos += 8
                if chunk_id == _DATA_ID:
                    self._saw_data = True
                    self._data_size = size
                    if size == _UNKNOWN_SIZE:
                        self._data_left = None       # open-ended live stream
                        self._state = _ST_DATA
                    elif size == 0:
                        self._data_left = 0
                        self._end_data_chunk()
                    else:
                        self._data_left = size
                        self._state = _ST_DATA
                else:
                    # odd-sized chunks carry one pad byte outside their payload
                    self._skip_left = size + (size & 1)
                    self._state = _ST_SKIP if self._skip_left else _ST_CHUNK

            elif state == _ST_SKIP:
                take = min(self._skip_left, n - pos)
                pos += take
                self._skip_left -= take
                if self._skip_left:
                    break
                self._state = _ST_CHUNK

            elif state == _ST_DATA:
                left = self._data_left
                avail = n - pos if left is None else min(left, n - pos)
                if avail:
                    self._absorb(buf[pos:pos + avail], out)
                    pos += avail
                    if left is not None:
                        self._data_left = left - avail
                if self._data_left == 0:
                    self._end_data_chunk()
                    continue
                break

            else:  # defensive: unknown state, stop parsing
                break

        self._pos = pos

    def _end_data_chunk(self):
        # A data chunk is frame-aligned; stray 1..3 tail bytes cannot form a
        # frame and are dropped rather than leaking into the next chunk.
        self._pending.clear()
        if self._data_size != _UNKNOWN_SIZE and (self._data_size & 1):
            self._skip_left = 1          # RIFF pad byte after odd-sized payload
            self._state = _ST_SKIP
        else:
            self._state = _ST_CHUNK
        self._data_size = 0
        self._data_left = 0

    def _absorb(self, data, out):
        pending = self._pending
        if pending:
            take = min(4 - len(pending), len(data))
            pending += data[:take]
            data = data[take:]
            if len(pending) < 4:
                return
            left, right = _FIELD.unpack(pending)
            pending.clear()
            self._emit(left, right, out)

        full = len(data) // 4
        if full:
            values = struct.unpack_from("<%dh" % (full * 2), data, 0)
            emit = self._emit
            for k in range(0, full * 2, 2):
                emit(values[k], values[k + 1], out)
            data = data[full * 4:]

        if data:
            pending += data

    def _emit(self, left, right, out):
        event = [self._frame_index, left, right]
        self._frame_index += 1
        out.append(event)
        if self._on_frame is not None:
            self._on_frame(event)

    def _trim(self):
        pos = self._pos
        if not pos:
            return
        # Compact only when the consumed prefix is worth it, so repeated
        # tiny feeds stay linear instead of copying the buffer every time.
        if pos >= 65536 or pos * 2 >= len(self._buf):
            del self._buf[:pos]
            self._pos = 0


# Friendly aliases for callers that prefer a shorter/other name.
Decoder = RiffPcmStreamDecoder
AudioStreamDecoder = RiffPcmStreamDecoder
RiffPcmStream = RiffPcmStreamDecoder
StreamDecoder = RiffPcmStreamDecoder
new_decoder = RiffPcmStreamDecoder


def _as_bytes(chunk):
    """Accept raw bytes-like blocks or ``fixture()``-style ``(raw, events)``."""
    if isinstance(chunk, (bytes, bytearray, memoryview)):
        return chunk
    if isinstance(chunk, tuple) and chunk and isinstance(
        chunk[0], (bytes, bytearray, memoryview)
    ):
        return chunk[0]
    # last resort: let bytearray() raise a clear TypeError for anything else
    return bytearray(chunk)


def decode_chunks(chunks, on_frame=None):
    """Decode an iterable of byte chunks; return the flat event list.

    Each item may be a bytes-like object or a ``fixture()`` segment tuple
    ``(raw, expected_events)``; only the raw bytes are used.
    """
    decoder = RiffPcmStreamDecoder(on_frame=on_frame)
    events = []
    for chunk in chunks:
        events.extend(decoder.feed(_as_bytes(chunk)))
    decoder.finish()
    return events


def decode_bytes(blob, on_frame=None):
    """Convenience wrapper for a stream that is already fully in memory.

    ``blob`` may also be a ``fixture()`` result (a list of segment tuples); it
    is then decoded segment by segment, preserving every event boundary.
    """
    if isinstance(blob, (bytes, bytearray, memoryview)):
        return decode_chunks((blob,), on_frame=on_frame)
    if isinstance(blob, tuple) and blob and isinstance(blob[0], int):
        return decode_chunks((blob[0],), on_frame=on_frame)
    return decode_chunks(blob, on_frame=on_frame)


def iter_events(chunks):
    """Lazily yield events as each input chunk is consumed.

    The generator asks for the next chunk only when no event is buffered, so a
    caller can hand over bytes as they arrive from a socket/file and receive
    each frame at the exact chunk that completed it.
    """
    decoder = RiffPcmStreamDecoder()
    for chunk in chunks:
        for event in decoder.feed(_as_bytes(chunk)):
            yield event
    decoder.finish()


def make_decoder(on_frame=None):
    """Factory so callers need not remember the class name."""
    return RiffPcmStreamDecoder(on_frame=on_frame)


# Module-level default stream, for callers that want a plain procedural entry
# point:  ``import solution; solution.feed(block)``.
_DEFAULT = None


def reset(on_frame=None):
    """Start a fresh default stream and return it."""
    global _DEFAULT
    _DEFAULT = RiffPcmStreamDecoder(on_frame=on_frame)
    return _DEFAULT


def feed(data):
    """Feed ``data`` into the default stream; return the frames it completed."""
    global _DEFAULT
    if _DEFAULT is None:
        _DEFAULT = RiffPcmStreamDecoder()
    return _DEFAULT.feed(data)


def finish():
    """Close the default stream."""
    global _DEFAULT
    if _DEFAULT is None:
        return []
    try:
        return _DEFAULT.finish()
    finally:
        _DEFAULT = None


# ``decode`` is the plainest name for "consume this iterable of blocks".
decode = decode_chunks


def decode_stream(fileobj, chunk_size=65536, on_frame=None, collect=True):
    """Decode a readable binary file object / socket, block by block.

    With ``collect`` the flat event list is returned; otherwise ``None`` and
    callers are expected to have supplied ``on_frame``.
    """
    decoder = RiffPcmStreamDecoder(on_frame=on_frame)
    events = [] if collect else None
    size = max(1, chunk_size)
    read = fileobj.read
    while True:
        block = read(size)
        if not block:
            break
        got = decoder.feed(block)
        if collect:
            events.extend(got)
    decoder.finish()
    return events


def _main(argv=None):
    import argparse
    import json
    import sys

    parser = argparse.ArgumentParser(
        description="Decode a RIFF/WAVE stereo 16-bit stream into JSON lines "
                    "of [frame_index, left, right]."
    )
    parser.add_argument(
        "--fixture", type=int, default=None, metavar="SEED",
        help="read the bundled fixture(SEED) instead of stdin",
    )
    parser.add_argument(
        "--chunk-size", type=int, default=65536,
        help="read stdin in blocks of this size (default: 65536)",
    )
    args = parser.parse_args(argv)

    decoder = RiffPcmStreamDecoder()
    sink = sys.stdout

    if args.fixture is not None:
        # Isolated mode (-I) does not put this script's directory on sys.path.
        import os

        here = os.path.dirname(os.path.abspath(__file__))
        if here not in sys.path:
            sys.path.insert(0, here)
        from fixture import fixture  # local generator supplied with the task

        for raw, _expected in fixture(args.fixture):
            for event in decoder.feed(raw):
                sink.write(json.dumps(event, separators=(",", ":")) + "\n")
    else:
        size = max(1, args.chunk_size)
        stream = sys.stdin.buffer
        while True:
            block = stream.read(size)
            if not block:
                break
            for event in decoder.feed(block):
                sink.write(json.dumps(event, separators=(",", ":")) + "\n")

    decoder.finish()
    return 0


if __name__ == "__main__":
    raise SystemExit(_main())
