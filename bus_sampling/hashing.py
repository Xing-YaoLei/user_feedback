"""Deterministic, seed-stable ranking of events.

Every ranking decision in this module is a pure function of
``(seed, event_id)``.  Nothing depends on arrival order, batch boundaries or
wall-clock time, which is what makes two deliveries of the same window agree.

Rank keys are 64-bit BLAKE2b digests rendered as 16 lowercase hex characters,
so lexicographic order is numeric order and stable across platforms and Python
versions.
"""

from __future__ import annotations

import hashlib
from typing import Final

_KEY_BYTES: Final[int] = 8
"""Digest size in bytes.  64 bits keeps accidental ties vanishingly rare while
staying trivially reproducible from the seed alone."""


def rank_key(seed: str | int, event_id: str) -> str:
    """Return the stable 16-hex-character rank key for ``event_id`` under ``seed``.

    Fields are joined with ``b"|"`` and a version tag, so a future change to the
    ranking scheme can coexist with stored keys instead of silently reshuffling
    them.
    """
    if not isinstance(event_id, str) or event_id == "":
        raise ValueError("event_id must be a non-empty string")
    payload = b"|".join(
        (
            b"bus-sampling/rank/v1",
            str(seed).encode("utf-8"),
            event_id.encode("utf-8"),
        )
    )
    return hashlib.blake2b(payload, digest_size=_KEY_BYTES).hexdigest()


def event_fingerprint(event_id: str, category: str, identity: str) -> str:
    """Stable identity used to detect a repeated report that changed meaning.

    An event may be reported many times; as long as the category and the
    caller-supplied identity stay the same it is the same sample.  A repeated id
    with a different ``(category, identity)`` is a conflict.
    """
    payload = b"|".join(
        (
            b"bus-sampling/fingerprint/v1",
            event_id.encode("utf-8"),
            category.encode("utf-8"),
            identity.encode("utf-8"),
        )
    )
    return hashlib.blake2b(payload, digest_size=_KEY_BYTES).hexdigest()
