"""Async GraphQL HTTP client.

Responsibilities (intentionally narrow):

* bound concurrency with an :class:`asyncio.Semaphore` — the collector may have
  many parent connections in flight, but only ``max_concurrency`` HTTP requests
  are ever outstanding
* optional minimum interval between requests (simple rate limiter)
* retry only **transport-level** failures (connection reset, 5xx, timeouts).
  HTTP 200 payloads containing GraphQL ``errors`` are returned untouched:
  those are partial responses the traversal engine must interpret, not
  transport errors
* expose per-request paths through an optional callback for demos/tests

Optional persisted queries
--------------------------
With ``use_persisted_queries=True`` (or ``execute(..., use_persisted=True)``)
the client stops resending the whole document once the server knows it:

1. every call first sends **only the fingerprint** plus its *own* variables;
2. if the server answers ``PersistedQueryNotFound`` (unknown fingerprint, or a
   restart cleared the registry) the client registers the document;
3. concurrent callers that all saw the same fingerprint missing on the same
   endpoint coalesce into **one** registration request; everyone keeps their
   own variables and receives their own ``data`` / ``errors``;
4. the registration runs in a shared :class:`asyncio.Task` awaited through
   :func:`asyncio.shield`, so cancelling any one caller does not cancel the
   registration — the remaining callers still use its result;
5. callers that do not opt in (the default, or any caller passing
   ``use_persisted=False``) keep sending the full document exactly as before.
"""

from __future__ import annotations

import asyncio
import json
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable

import aiohttp

from ..persisted import (
    PERSISTED_QUERY_FIELD,
    PERSISTED_QUERY_VERSION,
    fingerprint,
    is_hash_mismatch,
    is_not_found,
)

RequestCallback = Callable[[str, dict[str, Any]], Awaitable[None] | None]

# ``_ensure_registered`` outcome meaning "the document is/should now be
# registered on the server; retry the lookup".
_RETRY = object()


class TransportError(RuntimeError):
    """Raised when a request cannot be completed at the HTTP level."""


@dataclass
class GQLResponse:
    data: dict[str, Any] | None
    errors: list[dict[str, Any]]
    status: int
    attempts: int

    @property
    def has_graphql_errors(self) -> bool:
        return bool(self.errors)


@dataclass
class GQLClient:
    endpoint: str
    max_concurrency: int = 4
    min_interval: float = 0.0
    transport_retries: int = 3
    fail_rules: list[dict[str, Any]] | None = None
    on_request: RequestCallback | None = None
    request_count: int = 0
    use_persisted_queries: bool = False
    # constructor alias so ``GQLClient(persisted_queries=True)`` also works
    persisted_queries: bool | None = None
    # observability only: logical registration / lookup requests issued
    persisted_registrations: int = 0
    persisted_lookups: int = 0
    _semaphore: asyncio.Semaphore = field(init=False, repr=False)
    _rate_lock: asyncio.Lock = field(init=False, repr=False)
    _last_request: float = field(init=False, repr=False, default=0.0)
    _session: aiohttp.ClientSession | None = field(
        init=False, repr=False, default=None
    )
    # fingerprint -> loop time at which a registration last succeeded.  Used
    # to tell a stale "already registered" belief (server restarted) apart
    # from a lookup that was simply in flight while another caller registered.
    _registered: dict[str, float] = field(
        init=False, repr=False, default_factory=dict
    )
    # fingerprint -> in-flight registration task, shared by concurrent callers
    _registrations: dict[str, asyncio.Task[GQLResponse]] = field(
        init=False, repr=False, default_factory=dict
    )

    def __post_init__(self) -> None:
        if self.persisted_queries is not None:
            self.use_persisted_queries = self.persisted_queries
        self._semaphore = asyncio.Semaphore(self.max_concurrency)
        self._rate_lock = asyncio.Lock()

    async def __aenter__(self) -> "GQLClient":
        headers = {"Content-Type": "application/json"}
        if self.fail_rules:
            headers["X-Fail-Rules"] = json.dumps(self.fail_rules)
        timeout = aiohttp.ClientTimeout(total=20)
        self._session = aiohttp.ClientSession(headers=headers, timeout=timeout)
        return self

    async def __aexit__(self, *exc: Any) -> None:
        # shared registrations may outlive the caller that started them (that
        # is the point of shielding them): let them finish before closing.
        pending = [t for t in self._registrations.values() if not t.done()]
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
        self._registrations.clear()
        if self._session is not None:
            await self._session.close()
            self._session = None

    async def _throttle(self) -> None:
        if self.min_interval <= 0:
            return
        async with self._rate_lock:
            loop = asyncio.get_running_loop()
            now = loop.time()
            wait = self._last_request + self.min_interval - now
            if wait > 0:
                await asyncio.sleep(wait)
            self._last_request = loop.time()

    # ------------------------------------------------------------------ #
    # public API
    # ------------------------------------------------------------------ #

    async def execute(
        self,
        query: str,
        variables: dict[str, Any] | None = None,
        *,
        operation_name: str | None = None,
        use_persisted: bool | None = None,
    ) -> GQLResponse:
        assert self._session is not None, "client must be used as an async context"

        if use_persisted is None:
            persisted_enabled = self.use_persisted_queries
        else:
            persisted_enabled = use_persisted

        if not persisted_enabled:
            return await self._send(
                query,
                variables,
                operation_name=operation_name,
                include_query=True,
                digest=None,
            )

        digest = fingerprint(query)
        loop = asyncio.get_running_loop()

        # Bounded retries: each round is one lookup; a miss leads to (at most)
        # one coalesced registration, after which the lookup is retried.
        for _ in range(3):
            sent_at = loop.time()
            response = await self._lookup(digest, variables, operation_name, query)
            if not is_not_found(response.errors):
                return response

            outcome = await self._ensure_registered(
                digest, query, variables, operation_name, sent_at
            )
            if outcome is _RETRY:
                continue
            return outcome  # owner of the registration: its own variables ran

        raise TransportError(
            f"persisted query {digest} could not be registered and looked up"
        )

    # ------------------------------------------------------------------ #
    # persisted-query plumbing
    # ------------------------------------------------------------------ #

    def _persisted_payload(
        self,
        digest: str,
        variables: dict[str, Any] | None,
        operation_name: str | None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "variables": variables or {},
            "extensions": {
                PERSISTED_QUERY_FIELD: {
                    "version": PERSISTED_QUERY_VERSION,
                    "sha256Hash": digest,
                }
            },
        }
        if operation_name is not None:
            payload["operationName"] = operation_name
        return payload

    async def _lookup(
        self,
        digest: str,
        variables: dict[str, Any] | None,
        operation_name: str | None,
        query: str,
    ) -> GQLResponse:
        """Send only the fingerprint; the server resolves and executes it."""
        self.persisted_lookups += 1
        return await self._send(
            query,
            variables,
            operation_name=operation_name,
            include_query=False,
            digest=digest,
        )

    async def _ensure_registered(
        self,
        digest: str,
        query: str,
        variables: dict[str, Any] | None,
        operation_name: str | None,
        sent_at: float,
    ) -> Any:
        """Return the owner's registration response, or ``_RETRY``.

        A fingerprint is registered at most once per endpoint for a group of
        concurrent callers: whoever gets here first creates the shared task and
        the others await the same task.
        """
        registered_at = self._registered.get(digest)
        if registered_at is not None:
            if registered_at >= sent_at:
                # another caller registered this fingerprint after our lookup
                # was dispatched, so the "not found" answer is simply stale
                return _RETRY
            # older registration that the server has since forgotten (restart):
            # fall through and register again instead of trusting the cache
            self._registered.pop(digest, None)

        task = self._registrations.get(digest)
        owner = task is None
        if owner:
            self.persisted_registrations += 1
            task = asyncio.create_task(
                self._registration_request(
                    digest, query, variables, operation_name
                )
            )
            self._registrations[digest] = task
            task.add_done_callback(
                lambda t, d=digest: self._registration_finished(d, t)
            )

        # shield: a cancelled caller must not cancel the shared registration
        response = await asyncio.shield(task)
        if not owner or is_not_found(response.errors):
            return _RETRY
        return response

    async def _registration_request(
        self,
        digest: str,
        query: str,
        variables: dict[str, Any] | None,
        operation_name: str | None,
    ) -> GQLResponse:
        """Send ``query`` + fingerprint; the server verifies then registers it."""
        response = await self._send(
            query,
            variables,
            operation_name=operation_name,
            include_query=True,
            digest=digest,
        )
        if is_hash_mismatch(response.errors):
            raise TransportError(
                f"server rejected registration of {digest}: hash mismatch"
            )
        if not is_not_found(response.errors):
            self._registered[digest] = asyncio.get_running_loop().time()
        return response

    def _registration_finished(
        self, digest: str, task: asyncio.Task[GQLResponse]
    ) -> None:
        if self._registrations.get(digest) is task:
            del self._registrations[digest]
        # retrieve any exception even if every waiter was cancelled
        if not task.cancelled():
            task.exception()

    # ------------------------------------------------------------------ #
    # raw transport with retries
    # ------------------------------------------------------------------ #

    async def _send(
        self,
        query: str,
        variables: dict[str, Any] | None,
        *,
        operation_name: str | None,
        include_query: bool,
        digest: str | None,
    ) -> GQLResponse:
        assert self._session is not None, "client must be used as an async context"
        if digest is not None:
            payload = self._persisted_payload(digest, variables, operation_name)
            if include_query:
                payload["query"] = query
        else:
            payload = {"query": query, "variables": variables or {}}
            if operation_name is not None:
                payload["operationName"] = operation_name

        last_exc: Exception | None = None
        attempts = 0

        for attempt in range(1, self.transport_retries + 1):
            attempts = attempt
            async with self._semaphore:
                await self._throttle()
                self.request_count += 1
                if self.on_request is not None:
                    maybe = self.on_request(query, variables or {})
                    if asyncio.iscoroutine(maybe):
                        await maybe
                try:
                    async with self._session.post(
                        self.endpoint, json=payload
                    ) as resp:
                        text = await resp.text()
                except (aiohttp.ClientError, asyncio.TimeoutError) as exc:
                    last_exc = exc
                    await asyncio.sleep(0.05 * attempt)
                    continue

            # 5xx/429 are transport problems worth retrying; everything else
            # (including 200-with-errors) is handed back to the caller.
            if resp.status in (429,) or 500 <= resp.status < 600:
                last_exc = TransportError(
                    f"HTTP {resp.status} on attempt {attempt}: {text[:200]}"
                )
                await asyncio.sleep(0.05 * attempt)
                continue

            try:
                body = json.loads(text)
            except json.JSONDecodeError as exc:
                last_exc = TransportError(f"non-JSON response: {text[:200]}")
                if attempt < self.transport_retries:
                    await asyncio.sleep(0.05 * attempt)
                    continue
                raise TransportError(str(last_exc)) from exc

            if not isinstance(body, dict):
                raise TransportError(f"unexpected response body: {body!r}")
            return GQLResponse(
                data=body.get("data"),
                errors=body.get("errors") or [],
                status=resp.status,
                attempts=attempts,
            )

        raise TransportError(
            f"request failed after {attempts} attempts: {last_exc}"
        )
