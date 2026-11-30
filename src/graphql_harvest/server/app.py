"""aiohttp application exposing the schema over HTTP POST.

Response semantics on purpose:

* well-formed GraphQL requests always answer **HTTP 200**, even when the
  payload contains ``errors`` (standard GraphQL-over-HTTP behaviour)
* a partial execution yields both ``data`` (with ``null`` at the failed field)
  and ``errors`` (with the field ``path``); the collector uses the paths to
  retry only the failed subtree
* malformed JSON / missing query -> HTTP 400
* failure rules live in one process-wide :class:`FailureEngine` stored on the
  app, so a rule's ``times`` budget counts across requests (and therefore
  across collector retries); per-request rules from the ``X-Fail-Rules``
  header are merged into that same engine

Persisted queries (optional, backwards compatible)
--------------------------------------------------
A body may carry ``extensions.persistedQuery = {"version": 1, "sha256Hash":
"<hex>"}``.  Then:

* **hash only** (no ``query``) -> look the document up in the process-wide
  :class:`PersistedQueryRegistry`; an unknown fingerprint answers HTTP 200
  with the ``PersistedQueryNotFound`` sentinel error so the client can register;
* **hash + query** -> the server recomputes the fingerprint from the query
  text.  It registers (stores *only the document*) and executes only when the
  two match; a mismatch is rejected without touching the registry;
* requests without the extension, including ones carrying the full query,
  are executed exactly as before.
"""

from __future__ import annotations

import json
from typing import Any

from aiohttp import web
from graphql import ExecutionResult, execute, parse, validate

from ..persisted import (
    NOT_FOUND_CODE,
    NOT_FOUND_MESSAGE,
    PersistedQueryHashMismatch,
    PersistedQueryProtocolError,
    PersistedQueryRegistry,
    parse_extension,
)
from .failures import FailureEngine, parse_rules, rules_from_env
from .schema import SCHEMA

FAIL_RULES_HEADER = "X-Fail-Rules"
FAILURE_ENGINE_KEY = web.AppKey("failure_engine", FailureEngine)
PERSISTED_QUERY_REGISTRY_KEY = web.AppKey(
    "persisted_query_registry", PersistedQueryRegistry
)


def _format_result(result: ExecutionResult) -> dict[str, Any]:
    payload: dict[str, Any] = {"data": result.data}
    if result.errors:
        payload["errors"] = [
            {"message": str(e), "path": e.path} for e in result.errors
        ]
    return payload


def _protocol_error(
    message: str, code: str, *, status: int = 200
) -> web.Response:
    return web.json_response(
        {
            "data": None,
            "errors": [
                {"message": message, "path": None, "extensions": {"code": code}}
            ],
        },
        status=status,
    )


async def handle_graphql(request: web.Request) -> web.Response:
    try:
        body = await request.json()
    except json.JSONDecodeError:
        return web.json_response(
            {"errors": [{"message": "request body must be valid JSON"}]},
            status=400,
        )
    if not isinstance(body, dict):
        return web.json_response(
            {"errors": [{"message": "missing 'query' string in JSON body"}]},
            status=400,
        )

    try:
        persisted = parse_extension(body)
    except PersistedQueryProtocolError as exc:
        return _protocol_error(str(exc), exc.code)

    query = body.get("query")
    registry = request.app[PERSISTED_QUERY_REGISTRY_KEY]
    document = None
    if persisted is not None:
        digest = persisted["sha256Hash"]
        if query is not None:
            # Registration candidate: verify the fingerprint against the
            # supplied document *before* storing anything.  Only the document
            # itself is kept, variables are never part of a registration.
            if not isinstance(query, str):
                return web.json_response(
                    {"errors": [{"message": "missing 'query' string in JSON body"}]},
                    status=400,
                )
            try:
                registry.verify(digest, query)
            except PersistedQueryHashMismatch as exc:
                return _protocol_error(str(exc), exc.code)
            # a document that does not parse/validate is never registered:
            # storing it would poison every later lookup
            try:
                document = parse(query)
            except Exception as exc:  # GraphQLError on syntax problems
                return web.json_response(
                    {"data": None, "errors": [{"message": str(exc), "path": None}]},
                    status=200,
                )
            validation_errors = validate(SCHEMA, document)
            if validation_errors:
                return web.json_response(
                    _format_result(
                        ExecutionResult(data=None, errors=validation_errors)
                    ),
                    status=200,
                )
            registry.store(digest, query)
        else:
            # Lookup only: the document must already be registered.
            stored = registry.get(digest)
            if stored is None:
                return _protocol_error(NOT_FOUND_MESSAGE, NOT_FOUND_CODE)
            query = stored
    elif not isinstance(query, str):
        return web.json_response(
            {"errors": [{"message": "missing 'query' string in JSON body"}]},
            status=400,
        )

    variables = body.get("variables") or None
    operation_name = body.get("operationName")

    if document is None:
        try:
            document = parse(query)
        except Exception as exc:  # GraphQLError on syntax problems
            return web.json_response(
                {"data": None, "errors": [{"message": str(exc), "path": None}]},
                status=200,
            )

        validation_errors = validate(SCHEMA, document)
        if validation_errors:
            return web.json_response(
                _format_result(ExecutionResult(data=None, errors=validation_errors)),
                status=200,
            )

    # process-wide engine: failure budgets span requests/retries
    engine = request.app[FAILURE_ENGINE_KEY]
    header_raw = request.headers.get(FAIL_RULES_HEADER)
    try:
        for rule in parse_rules(header_raw):
            engine.add_rule(rule)
    except ValueError as exc:
        return web.json_response(
            {"errors": [{"message": str(exc), "path": None}]}, status=400
        )

    result = execute(
        SCHEMA,
        document,
        variable_values=variables,
        operation_name=operation_name,
        context_value={"engine": engine},
    )
    # execute() is synchronous with graphql-core; all our resolvers are sync.
    return web.json_response(_format_result(result), status=200)


async def handle_health(_request: web.Request) -> web.Response:
    return web.json_response({"status": "ok"})


def create_app() -> web.Application:
    app = web.Application()
    app[FAILURE_ENGINE_KEY] = FailureEngine(rules_from_env())
    app[PERSISTED_QUERY_REGISTRY_KEY] = PersistedQueryRegistry()
    app.router.add_post("/graphql", handle_graphql)
    app.router.add_get("/health", handle_health)
    return app


def run(host: str = "127.0.0.1", port: int = 8080) -> None:
    web.run_app(create_app(), host=host, port=port)


if __name__ == "__main__":
    run()
