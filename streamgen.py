"""Helpers that turn the provided ``fixture`` generator into test streams.

``fixture(seed)`` returns ``[(wire_bytes, matured_events), ...]`` where each
item is one outer message.  The helpers below flatten that into a byte string,
the expected event list, and the byte offset at which each event matures (the
offset just past the terminating newline of its ``seal`` line).
"""

from __future__ import annotations

import fixture


def wave(seed: int):
    """Return ``(stream_bytes, events, maturity_offsets)`` for one wave."""
    parts = fixture.fixture(seed)
    chunks: list[bytes] = []
    events: list = []
    maturity: list[int] = []
    pos = 0
    for raw, evs in parts:
        chunks.append(raw)
        pos += len(raw)
        for ev in evs:
            events.append(ev)
            maturity.append(pos)
    return b"".join(chunks), events, maturity


def concat_waves(seeds):
    """Concatenate several waves, keeping event ordinals continuous."""
    stream = bytearray()
    events: list = []
    maturity: list[int] = []
    for seed in seeds:
        chunk, evs, mat = wave(seed)
        base = len(stream)
        stream.extend(chunk)
        events.extend(evs)
        maturity.extend(base + m for m in mat)
    return bytes(stream), events, maturity


def events_at(maturity, offset: int):
    """Events that must have matured once exactly ``offset`` bytes arrived."""
    return sum(1 for m in maturity if m <= offset)
