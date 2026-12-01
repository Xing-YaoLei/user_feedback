"""Identifier generators.

The default :class:`UuidIdGenerator` produces globally unique ids.  Tests and
deterministic demos can inject :class:`SequentialIdGenerator` so identities are
predictable without touching any global state.
"""

from __future__ import annotations

import uuid
from typing import Protocol, runtime_checkable


@runtime_checkable
class IdGenerator(Protocol):
    def new_id(self, kind: str) -> str:
        """Return a fresh id prefixed with ``kind`` (e.g. ``delegation``)."""


class UuidIdGenerator:
    """``<kind>-<12 hex chars>`` backed by :func:`uuid.uuid4`."""

    def new_id(self, kind: str) -> str:
        return f"{kind}-{uuid.uuid4().hex[:12]}"


class SequentialIdGenerator:
    """Deterministic per-kind counter: ``<kind>-0001``, ``<kind>-0002`` ..."""

    def __init__(self, start: int = 1):
        self._counters: dict[str, int] = {}
        self._start = start

    def new_id(self, kind: str) -> str:
        n = self._counters.get(kind, self._start - 1) + 1
        self._counters[kind] = n
        return f"{kind}-{n:04d}"

    def next_value(self, kind: str) -> int:
        return self._counters.get(kind, self._start - 1) + 1
