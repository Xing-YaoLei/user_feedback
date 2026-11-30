"""Tests for the optional fingerprint lookup / registration flow.

Two layers are exercised:

* the real aiohttp service, to verify the wire protocol and that a registered
  document executes for later requests using their *own* variables;
* a small controllable in-process adapter, to observe every request body and
  to make registration timing deterministic (coalescing, cancellation, restart).

Nothing here reaches a real external service.
"""

from __future__ import annotations

import asyncio
import json

import aiohttp
import pytest
from aiohttp import web

from graphql_harvest.collector.client import GQLClient
from graphql_harvest.collector.client import _RETRY as _RETRY_FROM_CLIENT  # noqa: F401
from graphql_harvest.persisted import (
    NOT_FOUND_CODE,
    fingerprint,
)
from graphql_harvest.server.app import (
    PERSISTED_QUERY_REGISTRY_KEY,
    create_app,
)


# --------------------------------------------------------------------------- #
# helpers
# --------------------------------------------------------------------------- #


async def start_app(app: web.Application | None = None, port: int = 0):
    app = app or create_app()
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", port)
    await site.start()
    bound = site._server.sockets[0].getsockname()[1]
    return runner, f"http://127.0.0.1:{bound}/graphql", app


async def post(url, payload):
    async with aiohttp.ClientSession() as session:
        async with session.post(url, json=payload) as resp:
            return resp.status, await resp.json()


QUERY = """
query InstitutionsPage($first: Int) {
  institutions(first: $first) { totalCount edges { node { id } } }
}
"""


# --------------------------------------------------------------------------- #
# server protocol
# --------------------------------------------------------------------------- #


@pytest.mark.asyncio
async def test_unknown_fingerprint_reports_not_found(server_url):
    status, body = await post(
        server_url,
        {
            "variables": {"first": 1},
            "extensions": {
                "persistedQuery": {
                    "version": 1,
                    "sha256Hash": fingerprint(QUERY),
                }
            },
        },
    )
    assert status == 200
    assert body["data"] is None
    assert body["errors"][0]["extensions"]["code"] == NOT_FOUND_CODE


@pytest.mark.asyncio
async def test_register_then_execute_with_own_variables():
    runner, url, app = await start_app()
    registry = app[PERSISTED_QUERY_REGISTRY_KEY]
    try:
        digest = fingerprint(QUERY)
        status, body = await post(
            url,
            {
                "query": QUERY,
                "variables": {"first": 2},
                "extensions": {
                    "persistedQuery": {"version": 1, "sha256Hash": digest}
                },
            },
        )
        assert status == 200
        assert "errors" not in body
        assert body["data"]["institutions"]["totalCount"] == 6
        assert len(body["data"]["institutions"]["edges"]) == 2

        # registration stores only the document, never variables
        assert registry.documents() == {digest: QUERY}

        # a later hash-only request runs the stored document with new vars
        status, body2 = await post(
            url,
            {
                "variables": {"first": 4},
                "extensions": {
                    "persistedQuery": {"version": 1, "sha256Hash": digest}
                },
            },
        )
        assert status == 200
        assert "errors" not in body2
        assert len(body2["data"]["institutions"]["edges"]) == 4
    finally:
        await runner.cleanup()


@pytest.mark.asyncio
async def test_fingerprint_mismatch_is_rejected_without_registering():
    runner, url, app = await start_app()
    registry = app[PERSISTED_QUERY_REGISTRY_KEY]
    try:
        wrong = fingerprint("some other query")
        status, body = await post(
            url,
            {
                "query": QUERY,
                "extensions": {
                    "persistedQuery": {"version": 1, "sha256Hash": wrong}
                },
            },
        )
        assert status == 200
        assert body["data"] is None
        assert "does not match" in body["errors"][0]["message"]
        # nothing was registered under the claimed hash
        assert registry.documents() == {}
        assert wrong not in registry
    finally:
        await runner.cleanup()


@pytest.mark.asyncio
async def test_full_query_without_extension_still_executes(server_url):
    # backwards compatibility: the original request shape is untouched
    status, body = await post(
        server_url, {"query": QUERY, "variables": {"first": 1}}
    )
    assert status == 200
    assert "errors" not in body
    assert len(body["data"]["institutions"]["edges"]) == 1


@pytest.mark.asyncio
async def test_hash_only_without_query_or_registration_is_a_not_found(server_url):
    # hash-only lookup for something never registered is a normal 200 payload
    status, body = await post(
        server_url,
        {
            "extensions": {
                "persistedQuery": {
                    "version": 1,
                    "sha256Hash": fingerprint("never registered"),
                }
            }
        },
    )
    assert status == 200
    assert body["data"] is None
    assert body["errors"][0]["message"] == "PersistedQueryNotFound"


@pytest.mark.asyncio
async def test_registered_document_keeps_partial_errors(server_url):
    # persisted responses must preserve data + errors semantics unchanged
    rules = [
        {
            "path": ["experiment", "observations", "edges", 1, "node"],
            "id": "exp-1",
            "nodeId": "obs-02",
            "times": 1,
        }
    ]
    exp_query = """
    query ($id: String!) {
      experiment(id: $id) {
        id
        observations(first: 5) {
          edges { cursor node { id name value } }
          totalCount
        }
      }
    }
    """
    headers = {"X-Fail-Rules": json.dumps(rules)}
    digest = fingerprint(exp_query)
    async with aiohttp.ClientSession() as session:
        async with session.post(
            server_url,
            json={
                "query": exp_query,
                "variables": {"id": "exp-1"},
                "extensions": {
                    "persistedQuery": {"version": 1, "sha256Hash": digest}
                },
            },
            headers=headers,
        ) as resp:
            first = await resp.json()
        async with session.post(
            server_url,
            json={
                "variables": {"id": "exp-1"},
                "extensions": {
                    "persistedQuery": {"version": 1, "sha256Hash": digest}
                },
            },
            headers=headers,
        ) as resp:
            second = await resp.json()

    assert first["errors"] and first["data"]
    # second call: the rule's budget is spent, so the stored document runs
    # clean and returns the full page
    assert "errors" not in second
    assert second["data"]["experiment"]["observations"]["totalCount"] == 6
    edges = second["data"]["experiment"]["observations"]["edges"]
    assert edges[1]["node"]["id"] == "obs-02"
    # and the failure was isolated in the first response
    assert first["data"]["experiment"]["observations"]["edges"][1]["node"] is None


@pytest.mark.asyncio
async def test_client_surfaces_partial_errors_over_persisted_path(server_url):
    """A partial response must reach the caller untouched, not be mistaken for
    a registration miss."""
    rules = [
        {
            "path": ["experiment", "observations", "edges", 1, "node"],
            "id": "exp-1",
            "nodeId": "obs-02",
            "times": 1,
        }
    ]
    query = """
    query ($id: String!) {
      experiment(id: $id) {
        id
        observations(first: 5) { edges { node { id } } totalCount }
      }
    }
    """
    async with GQLClient(
        endpoint=server_url,
        use_persisted_queries=True,
        fail_rules=rules,
    ) as client:
        first = await client.execute(query, {"id": "exp-1"})
        second = await client.execute(query, {"id": "exp-1"})

    # the registration request carried the injected edge failure
    assert first.errors and first.data
    assert first.data["experiment"]["observations"]["edges"][1]["node"] is None
    # the follow-up lookup executed the registered document and is clean now
    assert second.errors == []
    assert second.data["experiment"]["observations"]["edges"][1]["node"]["id"] == "obs-02"
    # one registration only, despite the error payload
    assert client.persisted_registrations == 1


@pytest.mark.asyncio
async def test_malformed_persisted_extension_is_rejected(server_url):
    status, body = await post(
        server_url, {"query": QUERY, "extensions": {"persistedQuery": {"version": 1}}}
    )
    assert status == 200
    assert body["errors"][0]["extensions"]["code"] == "PERSISTED_QUERY_BAD_REQUEST"

    status2, body2 = await post(
        server_url,
        {
            "query": QUERY,
            "extensions": {"persistedQuery": {"version": 99, "sha256Hash": "x"}},
        },
    )
    assert status2 == 200
    assert body2["errors"][0]["extensions"]["code"] == "PERSISTED_QUERY_BAD_REQUEST"


@pytest.mark.asyncio
async def test_invalid_document_is_never_registered():
    runner, url, app = await start_app()
    registry = app[PERSISTED_QUERY_REGISTRY_KEY]
    try:
        broken = "query { thisFieldDoesNotExist { x } }"
        digest = fingerprint(broken)
        status, body = await post(
            url,
            {
                "query": broken,
                "extensions": {
                    "persistedQuery": {"version": 1, "sha256Hash": digest}
                },
            },
        )
        # validation error, HTTP 200, but nothing stored under the hash
        assert status == 200
        assert body["errors"]
        assert digest not in registry
        assert registry.documents() == {}

        # a syntax-broken document is likewise not registered
        syntax = "query { institutions(first: 1) "
        digest2 = fingerprint(syntax)
        _, body2 = await post(
            url,
            {
                "query": syntax,
                "extensions": {
                    "persistedQuery": {"version": 1, "sha256Hash": digest2}
                },
            },
        )
        assert body2["errors"]
        assert registry.documents() == {}
    finally:
        await runner.cleanup()


# --------------------------------------------------------------------------- #
# controllable adapter: records bodies, can delay registration
# --------------------------------------------------------------------------- #


class RecordingServer:
    """Local adapter that speaks the same persisted-query protocol.

    It records every request body, so tests can assert that later calls no
    longer carry the whole document, and it reports its own counters for
    lookup vs registration requests.
    """

    def __init__(self, *, registration_delay: float = 0.0) -> None:
        self.bodies: list[dict] = []
        self.documents: dict[str, str] = {}
        self.registration_requests = 0
        self.lookup_requests = 0
        self.full_query_requests = 0
        self.registration_delay = registration_delay
        self.runner: web.AppRunner | None = None
        self.url = ""

    async def start(self):
        app = web.Application()
        app.router.add_post("/graphql", self._handle)
        self.runner, self.url, _ = await start_app(app)
        return self

    async def stop(self):
        if self.runner is not None:
            await self.runner.cleanup()

    async def _handle(self, request: web.Request) -> web.Response:
        body = await request.json()
        self.bodies.append(body)
        variables = body.get("variables") or {}
        extension = (body.get("extensions") or {}).get("persistedQuery")

        def payload() -> dict:
            data = {"echo": variables}
            if variables.get("fail"):
                return {
                    "data": data,
                    "errors": [{"message": "boom", "path": ["echo"]}],
                }
            return {"data": data}

        if extension is None:
            self.full_query_requests += 1
            return web.json_response(payload())

        digest = extension["sha256Hash"]
        if "query" in body:
            self.registration_requests += 1
            if fingerprint(body["query"]) != digest:
                return web.json_response(
                    {
                        "data": None,
                        "errors": [
                            {
                                "message": "hash mismatch",
                                "extensions": {"code": "PERSISTED_QUERY_HASH_MISMATCH"},
                            }
                        ],
                    }
                )
            if self.registration_delay:
                await asyncio.sleep(self.registration_delay)
            self.documents[digest] = body["query"]
            return web.json_response(payload())

        self.lookup_requests += 1
        if digest not in self.documents:
            return web.json_response(
                {
                    "data": None,
                    "errors": [
                        {"message": "PersistedQueryNotFound", "extensions": {"code": NOT_FOUND_CODE}}
                    ],
                }
            )
        return web.json_response(payload())


# --------------------------------------------------------------------------- #
# client behaviour
# --------------------------------------------------------------------------- #


@pytest.mark.asyncio
async def test_default_client_still_sends_full_document():
    server = await RecordingServer().start()
    try:
        async with GQLClient(endpoint=server.url) as client:
            response = await client.execute(QUERY, {"first": 1})
        assert response.data == {"echo": {"first": 1}}
        assert server.full_query_requests == 1
        assert server.registration_requests == 0
        assert server.lookup_requests == 0
        assert server.bodies[0]["query"] == QUERY
    finally:
        await server.stop()


@pytest.mark.asyncio
async def test_persisted_client_registers_once_then_sends_only_fingerprint():
    server = await RecordingServer().start()
    try:
        async with GQLClient(endpoint=server.url, use_persisted_queries=True) as client:
            first = await client.execute(QUERY, {"first": 1})
            second = await client.execute(QUERY, {"first": 2})
            third = await client.execute(QUERY, {"first": 3})

        assert first.data == {"echo": {"first": 1}}
        assert second.data == {"echo": {"first": 2}}
        assert third.data == {"echo": {"first": 3}}
        assert server.registration_requests == 1
        # request sequence: lookup miss, the single registration, then
        # lookups that carry no document at all
        assert "query" not in server.bodies[0]  # first lookup: hash only
        assert server.bodies[1]["query"] == QUERY  # the one registration
        later = server.bodies[2:]
        assert len(later) == 2
        assert all("query" not in b for b in later)
        assert client.persisted_registrations == 1
    finally:
        await server.stop()


@pytest.mark.asyncio
async def test_execute_level_opt_in_leaves_other_calls_unchanged():
    server = await RecordingServer().start()
    try:
        async with GQLClient(endpoint=server.url) as client:
            await client.execute(QUERY, {"first": 1}, use_persisted=True)
            await client.execute(QUERY, {"first": 2})  # full-document call
        assert server.registration_requests == 1
        assert server.full_query_requests == 1
        assert "query" in server.bodies[-1]
    finally:
        await server.stop()


@pytest.mark.asyncio
async def test_concurrent_misses_share_a_single_registration():
    server = await RecordingServer(registration_delay=0.02).start()
    try:
        async with GQLClient(
            endpoint=server.url, use_persisted_queries=True, max_concurrency=8
        ) as client:
            results = await asyncio.gather(
                *[
                    client.execute(QUERY, {"first": n, "fail": n == 2})
                    for n in range(1, 7)
                ]
            )

        # exactly one registration left the client for this endpoint+fingerprint
        assert server.registration_requests == 1
        assert client.persisted_registrations == 1
        # each caller executed with its own variables and got its own payload
        for index, response in enumerate(results, start=1):
            assert response.data == {"echo": {"first": index, "fail": index == 2}}
        # only the caller that asked to fail received the error
        errored = [r for r in results if r.errors]
        assert len(errored) == 1
        assert errored[0].data == {"echo": {"first": 2, "fail": True}}
    finally:
        await server.stop()


@pytest.mark.asyncio
async def test_cancelling_one_caller_lets_waiters_use_the_registration():
    server = await RecordingServer(registration_delay=0.2).start()
    try:
        async with GQLClient(
            endpoint=server.url, use_persisted_queries=True, max_concurrency=8
        ) as client:
            tasks = [
                asyncio.create_task(client.execute(QUERY, {"first": n}))
                for n in range(1, 5)
            ]

            # wait until the shared registration is actually in flight
            while server.registration_requests < 1:
                await asyncio.sleep(0.005)

            cancelled = tasks[0]
            cancelled.cancel()
            with pytest.raises(asyncio.CancelledError):
                await cancelled

            remaining = await asyncio.wait_for(
                asyncio.gather(*tasks[1:]), timeout=5
            )

        assert server.registration_requests == 1
        for index, response in enumerate(remaining, start=2):
            assert response.data == {"echo": {"first": index}}
        assert len(server.documents) == 1
    finally:
        await server.stop()


@pytest.mark.asyncio
async def test_cancelling_the_registration_owner_leaves_waiters_working():
    """Cancel the caller that *started* the registration, not a waiter."""
    server = await RecordingServer(registration_delay=0.15).start()
    try:
        async with GQLClient(endpoint=server.url, use_persisted_queries=True) as client:
            digest = fingerprint(QUERY)

            owner = asyncio.create_task(
                client._ensure_registered(digest, QUERY, {"first": 1}, None, 0.0)
            )
            # let the owner create the shared registration task
            while digest not in client._registrations:
                await asyncio.sleep(0.002)

            waiter = asyncio.create_task(
                client._ensure_registered(digest, QUERY, {"first": 2}, None, 0.0)
            )
            await asyncio.sleep(0.01)  # waiter joins the existing task

            owner.cancel()
            with pytest.raises(asyncio.CancelledError):
                await owner

            # the waiter receives the shared outcome and can continue: the
            # document is registered even though the owner was cancelled
            outcome = await asyncio.wait_for(waiter, timeout=5)
            assert outcome is _RETRY_FROM_CLIENT
            assert digest in server.documents

            # ... and its follow-up lookup executes with its own variables
            response = await client._lookup(
                digest, {"first": 2}, None, QUERY
            )
            assert response.data == {"echo": {"first": 2}}
            assert response.errors == []
        assert server.registration_requests == 1
    finally:
        await server.stop()


@pytest.mark.asyncio
async def test_registry_reset_is_recovered_by_the_same_concurrent_group():
    server = await RecordingServer(registration_delay=0.01).start()
    try:
        async with GQLClient(
            endpoint=server.url, use_persisted_queries=True, max_concurrency=8
        ) as client:
            first_round = await asyncio.gather(
                *[client.execute(QUERY, {"first": n}) for n in range(1, 4)]
            )
            assert server.registration_requests == 1

            # simulate a server restart clearing every registration
            server.documents.clear()

            second_round = await asyncio.gather(
                *[client.execute(QUERY, {"first": n}) for n in range(4, 7)]
            )

        assert all(r.data for r in first_round)
        assert all(r.data for r in second_round)
        for index, response in enumerate(second_round, start=4):
            assert response.data == {"echo": {"first": index}}
        # the group registered again exactly once after the reset
        assert server.registration_requests == 2
        assert client.persisted_registrations == 2
    finally:
        await server.stop()


@pytest.mark.asyncio
async def test_real_server_restart_is_recovered_without_full_documents():
    runner1, url1, app1 = await start_app()
    bound_port = int(url1.rsplit(":", 1)[1].split("/")[0])

    async with GQLClient(endpoint=url1, use_persisted_queries=True) as client:
        async def group():
            return await asyncio.gather(
                *[client.execute(QUERY, {"first": n}) for n in range(1, 4)]
            )

        first = await group()
        assert all(r.errors == [] for r in first)
        assert len(app1[PERSISTED_QUERY_REGISTRY_KEY]) == 1

        # true restart: tear the service down and rebind a *fresh* app (empty
        # registry) on the same address; the client still caches the hash.
        await runner1.cleanup()
        runner2, url2, app2 = await start_app(port=bound_port)
        assert url2 == url1
        try:
            second = await group()
        finally:
            await runner2.cleanup()

    assert all(r.errors == [] for r in second)
    # each response reflects its own variables (page size)
    assert [len(r.data["institutions"]["edges"]) for r in second] == [1, 2, 3]
    assert len(app2[PERSISTED_QUERY_REGISTRY_KEY]) == 1


# --------------------------------------------------------------------------- #
# engine integration: a whole harvest over the fingerprint flow
# --------------------------------------------------------------------------- #


@pytest.mark.asyncio
async def test_full_harvest_over_persisted_queries(tmp_path):
    from graphql_harvest.collector.engine import HarvestEngine
    from graphql_harvest.collector.store import Store
    from graphql_harvest.collector.queries import (
        EXPERIMENTS_QUERY,
        INSTITUTIONS_QUERY,
        OBSERVATIONS_QUERY,
    )

    runner, url, app = await start_app()
    registry = app[PERSISTED_QUERY_REGISTRY_KEY]
    try:
        instruments: list[dict] = []

        class Recorder:
            async def handle(self, _query, variables):
                instruments.append(dict(variables))

        db = tmp_path / "persisted.db"
        async with GQLClient(
            endpoint=url,
            max_concurrency=4,
            use_persisted_queries=True,
            on_request=Recorder().handle,
        ) as client:
            store = Store(db)
            engine = HarvestEngine(
                client=client,
                store=store,
                page_size=3,
                max_workers=4,
                base_backoff=0.01,
            )
            summary = await engine.run()

        assert summary.dead_letters == []
        counts = store.counts()
        assert counts["institutions"] == 6
        assert counts["experiments"] == 11
        assert counts["observations"] == 20
        assert counts["experiment_observation_links"] == 46

        # exactly one registration per distinct document, despite many pages
        assert len(registry) == 3
        assert set(registry.documents().values()) == {
            INSTITUTIONS_QUERY,
            EXPERIMENTS_QUERY,
            OBSERVATIONS_QUERY,
        }
        # the client cached those same three and never re-registered
        assert client.persisted_registrations == 3
        store.close()
    finally:
        await runner.cleanup()


@pytest.mark.asyncio
async def test_harvest_resumes_after_restart_clearing_registrations(tmp_path):
    from graphql_harvest.collector.engine import HarvestEngine
    from graphql_harvest.collector.store import Store

    runner1, url1, app1 = await start_app()
    bound_port = int(url1.rsplit(":", 1)[1].split("/")[0])
    db = tmp_path / "resume.db"

    async with GQLClient(endpoint=url1, use_persisted_queries=True) as client:
        store = Store(db)
        engine = HarvestEngine(
            client=client, store=store, page_size=2, max_workers=4,
            base_backoff=0.01,
        )

        # cancel only once pages are already landing: lookups/registration are
        # extra round trips, so a raw request-count threshold can fire while
        # nothing is committed yet
        async def cancel_after_commit():
            while store.counts()["institutions"] < 2:
                await asyncio.sleep(0.005)
            task.cancel()

        task = asyncio.create_task(engine.run())
        canceller = asyncio.create_task(cancel_after_commit())
        with pytest.raises(asyncio.CancelledError):
            await task
        await canceller
        assert store.unfinished_scopes() or store.counts()["institutions"] < 6
        store.close()

        # restart the service: fresh app, empty registration registry
        await runner1.cleanup()
        runner2, url2, app2 = await start_app(port=bound_port)
        assert url2 == url1
        assert len(app2[PERSISTED_QUERY_REGISTRY_KEY]) == 0
        try:
            store2 = Store(db)
            engine2 = HarvestEngine(
                client=client, store=store2, page_size=2, max_workers=4,
                base_backoff=0.01,
            )
            summary = await engine2.run()
        finally:
            await runner2.cleanup()

    assert summary.dead_letters == []
    counts = store2.counts()
    assert counts["institutions"] == 6
    assert counts["observations"] == 20
    assert counts["experiment_observation_links"] == 46
    # the restarted server re-registered the documents it had forgotten
    assert len(app2[PERSISTED_QUERY_REGISTRY_KEY]) >= 1
    store2.close()
