"""Example 5 — persisted queries: register once, then send only a fingerprint.

Demonstrates the optional fingerprint flow end to end, entirely locally:

1. a first harvest where the client sends the document once per distinct
   query so the server can register it, then sends only the SHA-256
   fingerprint on every later page;
2. a *simulated server restart* (a brand-new app with an empty registry): the
   same group of concurrent requests sees its cached fingerprints missing,
   performs exactly one registration per document again, and finishes.

Variables are never part of a registration, so each page still executes with
its own ``first`` / ``after`` / ``id`` values.

Run:
    python examples/05_persisted_queries.py
"""

from __future__ import annotations

import asyncio
import tempfile
from pathlib import Path

from aiohttp import web

from graphql_harvest.collector.client import GQLClient
from graphql_harvest.collector.engine import HarvestEngine
from graphql_harvest.collector.store import Store
from graphql_harvest.server.app import PERSISTED_QUERY_REGISTRY_KEY, create_app


async def start_server() -> tuple[web.AppRunner, str, web.Application]:
    app = create_app()
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    url = f"http://127.0.0.1:{site._server.sockets[0].getsockname()[1]}/graphql"
    return runner, url, app


async def main() -> None:
    runner, url, app = await start_server()
    registry = app[PERSISTED_QUERY_REGISTRY_KEY]

    with tempfile.TemporaryDirectory() as tmp:
        db = Path(tmp) / "persisted.db"

        async with GQLClient(
            endpoint=url, max_concurrency=4, use_persisted_queries=True
        ) as client:
            store = Store(db)
            engine = HarvestEngine(
                client=client, store=store, page_size=4, max_workers=4,
                base_backoff=0.01,
            )
            first = await engine.run()

            print("--- first harvest ---")
            print(f"logical HTTP requests : {first.requests}")
            print(f"registrations sent    : {client.persisted_registrations}")
            print(f"lookups sent          : {client.persisted_lookups}")
            print(f"documents registered  : {len(registry)}")

            assert first.dead_letters == []
            assert first.counts["observations"] == 20
            assert len(registry) == 3  # one document per layer query
            # only the document text is stored, never variables
            assert all(isinstance(doc, str) for doc in registry.documents().values())

            # --- simulated restart: fresh app, empty registry ---------- #
            await runner.cleanup()
            runner, url, app = await start_server()
            registry = app[PERSISTED_QUERY_REGISTRY_KEY]
            assert len(registry) == 0  # forgotten everything
            client.endpoint = url

            async def concurrent_group():
                # three concurrent calls to the same endpoint/fingerprint all
                # see it missing; only one registration is performed
                return await asyncio.gather(
                    *[
                        client.execute(
                            "query ($first: Int) { institutions(first: $first) "
                            "{ totalCount edges { node { id } } } }",
                            {"first": n},
                        )
                        for n in (1, 2, 3)
                    ]
                )

            replies = await concurrent_group()
            print("\n--- after restart (registry cleared) ---")
            print(f"registrations so far  : {client.persisted_registrations}")
            print("page sizes per reply  :",
                  [len(r.data["institutions"]["edges"]) for r in replies])
            print(f"documents registered  : {len(registry)}")

            assert [len(r.data["institutions"]["edges"]) for r in replies] == [1, 2, 3]
            assert len(registry) == 1  # single re-registration for the group
            assert client.persisted_registrations == 4  # 3 layers + 1 re-registered
            store.close()

    await runner.cleanup()
    print("\neach caller kept its own variables; only the document was registered, "
          "and the restart was recovered with one registration per query.")


if __name__ == "__main__":
    asyncio.run(main())
