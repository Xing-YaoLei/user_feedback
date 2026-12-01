"""Parsing and strict validation of shard wire payloads.

Supported response schema (JSON object, or a parsed mapping)::

    {
      "shard_id": "shard-a",
      "dir_version": 3,
      "status": "ok",            // optional: "ok" (default) or "empty"
      "instances": [             // optional; [] with status "ok" is explicit empty
        {"id": "inst-1", "address": "10.0.0.1:8080", "labels": {"zone": "a"}}
      ]
    }

The parser never turns a missing field, a timeout, or a malformed document
into an empty answer: every problem raises :class:`~service_discovery.errors.ParseError`.
"""

from __future__ import annotations

import json
from collections.abc import Mapping
from typing import Any

from .errors import ParseError
from .model import Instance, ResponseKind, ShardResponse


def load_mapping(payload: Any, what: str = "payload") -> Mapping[str, Any]:
    """Accept a mapping or a JSON ``str``/``bytes`` document and return a mapping."""
    if isinstance(payload, (str, bytes, bytearray)):
        try:
            payload = json.loads(payload)
        except (json.JSONDecodeError, UnicodeDecodeError) as exc:
            raise ParseError(f"invalid JSON {what}: {exc}") from exc
    if not isinstance(payload, Mapping):
        raise ParseError(f"{what} must be a JSON object, got {type(payload).__name__}")
    return payload


def _parse_version(value: Any, field_name: str) -> int:
    # bool is a subclass of int; a directory version of True is a wire bug.
    if isinstance(value, bool) or not isinstance(value, int):
        raise ParseError(
            f"{field_name} must be an integer, got {type(value).__name__}: {value!r}"
        )
    if value < 0:
        raise ParseError(f"{field_name} must be non-negative, got {value}")
    return value


def parse_instance(data: Any) -> Instance:
    """Parse and validate one instance object."""
    if not isinstance(data, Mapping):
        raise ParseError(f"instance must be a JSON object, got {type(data).__name__}")

    instance_id = data.get("id")
    if not isinstance(instance_id, str) or not instance_id.strip():
        raise ParseError("instance.id must be a non-empty string")

    address = data.get("address")
    if address is not None and not isinstance(address, str):
        raise ParseError(f"instance.address must be a string or null, got {type(address).__name__}")

    labels_raw = data.get("labels", {})
    if labels_raw is None:
        labels_raw = {}
    if not isinstance(labels_raw, Mapping):
        raise ParseError("instance.labels must be a JSON object")
    labels: dict[str, str] = {}
    for key, value in labels_raw.items():
        if not isinstance(key, str):
            raise ParseError(f"label keys must be strings, got {key!r}")
        if not isinstance(value, str):
            raise ParseError(f"label {key!r} values must be strings, got {type(value).__name__}")
        labels[key] = value

    return Instance(id=instance_id, address=address, labels=labels)


def parse_response(payload: Any) -> ShardResponse:
    """Parse a shard response from a mapping or JSON text.

    Returns a :class:`ShardResponse` whose ``kind`` is ``EMPTY`` exactly when
    the shard explicitly reported no instances. Raises :class:`ParseError` for
    any malformed or contradictory payload.
    """
    data = load_mapping(payload, "shard response")

    shard_id = data.get("shard_id")
    if not isinstance(shard_id, str) or not shard_id.strip():
        raise ParseError("response.shard_id must be a non-empty string")

    dir_version = _parse_version(data.get("dir_version"), "response.dir_version")

    raw_status = data.get("status")
    if raw_status is not None and not isinstance(raw_status, str):
        raise ParseError(f"response.status must be a string, got {type(raw_status).__name__}")
    if raw_status is not None and raw_status not in ("ok", "empty"):
        raise ParseError(
            f"unsupported response.status {raw_status!r}; expected 'ok' or 'empty'"
        )

    instances_raw = data.get("instances", ())
    if instances_raw is None:
        instances_raw = ()
    if not isinstance(instances_raw, (list, tuple)):
        raise ParseError("response.instances must be a list")
    instances = tuple(parse_instance(item) for item in instances_raw)

    explicit_empty_marker = raw_status == "empty"
    if explicit_empty_marker and instances:
        raise ParseError(
            "contradictory response: status='empty' but a non-empty instances list was provided"
        )

    # A well-formed successful response with zero instances is an explicit
    # empty answer. Only transport-level failures (timeout/unavailable/parse
    # error) are allowed to stay "unknown".
    if explicit_empty_marker or not instances:
        kind = ResponseKind.EMPTY
    else:
        kind = ResponseKind.INSTANCES

    return ShardResponse(
        shard_id=shard_id,
        dir_version=dir_version,
        kind=kind,
        instances=instances,
        status=raw_status,
    )


def parse_responses(payloads: Any) -> tuple[ShardResponse, ...]:
    """Parse a sequence of responses, preserving order."""
    if isinstance(payloads, (str, bytes, bytearray)) or not isinstance(
        payloads, (list, tuple)
    ):
        raise ParseError("parse_responses expects a list/tuple of payloads")
    return tuple(parse_response(payload) for payload in payloads)
