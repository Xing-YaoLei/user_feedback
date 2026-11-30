"""Automatic persisted queries: deterministic fingerprints and a document registry.

Protocol (both sides share this module):

* the fingerprint of a query is the lowercase hex SHA-256 of the **query text**
  exactly as written (no normalisation, no whitespace folding);
* requests may carry ``extensions.persistedQuery``::

      {"version": 1, "sha256Hash": "<hex>"}

* a request that carries only the fingerprint asks the server to execute the
  document it already registered under that fingerprint;
* a request that carries the fingerprint **and** the full ``query`` is a
  registration candidate: the server recomputes the fingerprint, refuses to
  register when it does not match the document, and otherwise stores *only the
  document* keyed by the fingerprint before executing;
* an unknown fingerprint yields a regular HTTP-200 GraphQL payload with the
  sentinel error :data:`NOT_FOUND_MESSAGE`, which the client turns into a
  one-shot registration.

Registrations live in :class:`PersistedQueryRegistry`, which is held on the
aiohttp application.  A process restart therefore starts with an empty registry
and clients simply register again on the next miss.
"""

from __future__ import annotations

import hashlib
from typing import Any

PERSISTED_QUERY_FIELD = "persistedQuery"
PERSISTED_QUERY_VERSION = 1

NOT_FOUND_MESSAGE = "PersistedQueryNotFound"
NOT_FOUND_CODE = "PERSISTED_QUERY_NOT_FOUND"

HASH_MISMATCH_MESSAGE = (
    "provided sha256Hash does not match the query document; query not registered"
)
HASH_MISMATCH_CODE = "PERSISTED_QUERY_HASH_MISMATCH"

BAD_REQUEST_MESSAGE = "malformed persisted query extension"
BAD_REQUEST_CODE = "PERSISTED_QUERY_BAD_REQUEST"


class PersistedQueryProtocolError(ValueError):
    """Raised when the persisted-query extension is malformed."""

    def __init__(self, message: str, code: str = BAD_REQUEST_CODE) -> None:
        super().__init__(message)
        self.code = code


class PersistedQueryHashMismatch(PersistedQueryProtocolError):
    """The supplied fingerprint does not match the supplied document."""

    def __init__(self) -> None:
        super().__init__(HASH_MISMATCH_MESSAGE, HASH_MISMATCH_CODE)


def fingerprint(query: str) -> str:
    """Return the deterministic fingerprint of a query document."""
    if not isinstance(query, str):
        raise TypeError("query must be a string")
    return hashlib.sha256(query.encode("utf-8")).hexdigest()


def parse_extension(body: dict[str, Any]) -> dict[str, Any] | None:
    """Extract and validate ``extensions.persistedQuery`` from a request body.

    Returns ``None`` when the request does not use persisted queries at all,
    so ordinary requests that carry the full document keep working untouched.
    """
    extensions = body.get("extensions")
    if extensions is None:
        return None
    if not isinstance(extensions, dict):
        raise PersistedQueryProtocolError("'extensions' must be a JSON object")

    persisted = extensions.get(PERSISTED_QUERY_FIELD)
    if persisted is None:
        return None
    if not isinstance(persisted, dict):
        raise PersistedQueryProtocolError(
            f"'extensions.{PERSISTED_QUERY_FIELD}' must be a JSON object"
        )

    version = persisted.get("version", PERSISTED_QUERY_VERSION)
    if version != PERSISTED_QUERY_VERSION:
        raise PersistedQueryProtocolError(
            f"unsupported persisted query version: {version!r}"
        )

    digest = persisted.get("sha256Hash")
    if not isinstance(digest, str) or not digest:
        raise PersistedQueryProtocolError(
            f"'extensions.{PERSISTED_QUERY_FIELD}.sha256Hash' must be a "
            "non-empty string"
        )
    return persisted


def is_not_found(errors: list[dict[str, Any]]) -> bool:
    """True when a response means 'this fingerprint is not registered'."""
    return any(
        (err.get("extensions") or {}).get("code") == NOT_FOUND_CODE
        or err.get("message") == NOT_FOUND_MESSAGE
        for err in errors
    )


def is_hash_mismatch(errors: list[dict[str, Any]]) -> bool:
    """True when the server rejected a registration because the hash mismatched."""
    return any(
        (err.get("extensions") or {}).get("code") == HASH_MISMATCH_CODE
        or err.get("message") == HASH_MISMATCH_MESSAGE
        for err in errors
    )


class PersistedQueryRegistry:
    """In-memory ``fingerprint -> query document`` map.

    Only documents are stored: variables, operation names and results are never
    part of a registration, so every caller can reuse a registration while
    executing with its own variables.
    """

    def __init__(self) -> None:
        self._documents: dict[str, str] = {}
        # Lightweight observability used by tests/examples; the registry
        # itself never stores anything besides the documents.
        self.lookup_count = 0
        self.hit_count = 0
        self.miss_count = 0
        self.registration_count = 0
        self.mismatch_count = 0

    # -- registration -------------------------------------------------- #

    def verify(self, digest: str, query: str) -> None:
        """Check that the document matches the fingerprint before storing it."""
        if fingerprint(query) != digest:
            self.mismatch_count += 1
            raise PersistedQueryHashMismatch()

    def store(self, digest: str, query: str) -> None:
        """Store an already-verified document under its fingerprint."""
        self.registration_count += 1
        self._documents[digest] = query

    def register(self, digest: str, query: str) -> None:
        """Verify the fingerprint and store the document in one step."""
        self.verify(digest, query)
        self.store(digest, query)

    # -- lookup -------------------------------------------------------- #

    def get(self, digest: str) -> str | None:
        self.lookup_count += 1
        document = self._documents.get(digest)
        if document is None:
            self.miss_count += 1
        else:
            self.hit_count += 1
        return document

    # -- inspection ---------------------------------------------------- #

    def documents(self) -> dict[str, str]:
        """Copy of the registry contents (fingerprint -> document)."""
        return dict(self._documents)

    def clear(self) -> None:
        """Drop every registration (simulates a server restart)."""
        self._documents.clear()

    def stats(self) -> dict[str, int]:
        return {
            "lookups": self.lookup_count,
            "hits": self.hit_count,
            "misses": self.miss_count,
            "registrations": self.registration_count,
            "mismatches": self.mismatch_count,
        }

    def __len__(self) -> int:
        return len(self._documents)

    def __contains__(self, digest: object) -> bool:
        return digest in self._documents
