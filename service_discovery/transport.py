"""Shard transport adapters.

The aggregator depends only on the :class:`ShardTransport` protocol. Tests and
simulations use :class:`ScriptedTransport` to reproduce races deterministically
(logical arrival times instead of real threads/sleeps) and
:class:`InMemoryShardTransport` as a controllable data adapter. A production
HTTP/gRPC adapter can implement the same protocol and translate its own
timeouts into :class:`CallFailure`.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Protocol, runtime_checkable

from .errors import ParseError, ShardError, ShardProtocolError, ShardTimeout, ShardUnavailable
from .model import ResponseKind, ShardResponse
from .parsing import parse_response
from .ranges import KeyRange


@dataclass(frozen=True)
class ShardCall:
    """One routed shard request for a specific scope fragment."""

    shard_id: str
    range: KeyRange
    dir_version: int
    timeout: float
    started_at: float


@dataclass(frozen=True)
class CallResponse:
    """A shard outcome that produced a parsed response.

    ``at`` is the logical elapsed time (seconds since the query started) at
    which the response arrived; the aggregator compares it with the deadline.
    """

    response: ShardResponse
    at: float = 0.0


@dataclass(frozen=True)
class CallFailure:
    """A shard outcome that failed before producing usable evidence."""

    error: ShardError
    at: float = 0.0


CallOutcome = CallResponse | CallFailure


@runtime_checkable
class ShardTransport(Protocol):
    def fetch(self, call: ShardCall) -> CallOutcome:
        """Return the shard outcome for ``call``.

        Implementations should raise nothing for expected shard failures: encode
        timeouts/unavailability/protocol errors as :class:`CallFailure`.
        """


@dataclass(frozen=True)
class ScriptedCall:
    """One scripted shard outcome.

    Use the classmethods :meth:`empty`, :meth:`instances`, :meth:`raw`,
    :meth:`timeout`, :meth:`unavailable`, or :meth:`protocol_error`.
    """

    at: float = 0.0
    response: ShardResponse | None = None
    raw_payload: Any = None
    error: ShardError | None = None

    @classmethod
    def empty(
        cls,
        shard_id: str,
        dir_version: int,
        *,
        at: float = 0.0,
        status: str | None = None,
    ) -> "ScriptedCall":
        return cls(
            at=at,
            response=ShardResponse(
                shard_id=shard_id,
                dir_version=dir_version,
                kind=ResponseKind.EMPTY,
                instances=(),
                status=status or "empty",
            ),
        )

    @classmethod
    def instances(
        cls,
        shard_id: str,
        dir_version: int,
        instances: tuple[Any, ...] | list[Any],
        *,
        at: float = 0.0,
    ) -> "ScriptedCall":
        from .model import Instance

        parsed: list[Instance] = []
        for item in instances:
            if isinstance(item, Instance):
                parsed.append(item)
            else:
                # Route raw instance dicts through the strict parser.
                parsed.append(parse_response({"shard_id": shard_id, "dir_version": dir_version,
                                              "status": "ok", "instances": [item]}).instances[0])
        return cls(
            at=at,
            response=ShardResponse(
                shard_id=shard_id,
                dir_version=dir_version,
                kind=ResponseKind.INSTANCES,
                instances=tuple(parsed),
                status="ok",
            ),
        )

    @classmethod
    def raw(cls, payload: Any, *, at: float = 0.0) -> "ScriptedCall":
        """Script a raw wire payload; it is parsed when the call is executed."""
        return cls(at=at, raw_payload=payload)

    @classmethod
    def timeout(cls, *, at: float | None = None) -> "ScriptedCall":
        return cls(at=float(at) if at is not None else 0.0, error=ShardTimeout("shard timed out"))

    @classmethod
    def unavailable(cls, detail: str = "shard unavailable", *, at: float = 0.0) -> "ScriptedCall":
        return cls(at=at, error=ShardUnavailable(detail))

    @classmethod
    def protocol_error(cls, detail: str = "malformed shard payload", *, at: float = 0.0) -> "ScriptedCall":
        return cls(at=at, error=ShardProtocolError(detail))

    def resolve(self) -> CallOutcome:
        if self.error is not None:
            return CallFailure(self.error, self.at)
        if self.response is not None:
            return CallResponse(self.response, self.at)
        try:
            response = parse_response(self.raw_payload)
        except ParseError as exc:
            return CallFailure(ShardProtocolError(str(exc)), self.at)
        return CallResponse(response, self.at)


class ScriptedTransport:
    """Transport that replays a queue of :class:`ScriptedCall` per shard.

    Every call is recorded in :attr:`calls` so tests can assert fan-out ranges
    and shard routing. Queues are consumed in order; calling a shard whose
    queue is exhausted is a test error and raises ``RuntimeError``.
    """

    def __init__(self, scripts: Mapping[str, Sequence[ScriptedCall]] | None = None) -> None:
        self._queues: dict[str, list[ScriptedCall]] = {}
        self.calls: list[ShardCall] = []
        if scripts:
            for shard_id, queue in scripts.items():
                self._queues[shard_id] = list(queue)

    def add(self, shard_id: str, script: ScriptedCall) -> None:
        self._queues.setdefault(shard_id, []).append(script)

    def fetch(self, call: ShardCall) -> CallOutcome:
        self.calls.append(call)
        queue = self._queues.get(call.shard_id)
        if not queue:
            raise RuntimeError(
                f"ScriptedTransport has no scripted outcome for shard {call.shard_id!r} "
                f"(call range={call.range}, version={call.dir_version})"
            )
        return queue.pop(0).resolve()


class InMemoryShardTransport:
    """Controllable data adapter backed by an in-memory ``shard -> {key: Instance}`` store.

    The shard answers for the requested directory version and returns the
    instances whose integer keys fall inside the call range. Per-shard fault
    injection and logical latency allow partial-failure scenarios without any
    network or real sleeping.
    """

    def __init__(
        self,
        store: Mapping[str, Mapping[int, Any]],
        *,
        faults: Mapping[str, ShardError] | None = None,
        latency: Mapping[str, float] | None = None,
    ) -> None:
        from .model import Instance

        self.store: dict[str, dict[int, Instance]] = {}
        for shard_id, keyed in store.items():
            bucket: dict[int, Instance] = {}
            for key, item in keyed.items():
                bucket[key] = item if isinstance(item, Instance) else Instance(**item)
            self.store[shard_id] = bucket
        self.faults: dict[str, ShardError] = dict(faults or {})
        self.latency: dict[str, float] = dict(latency or {})
        self.calls: list[ShardCall] = []

    def fetch(self, call: ShardCall) -> CallOutcome:
        self.calls.append(call)
        latency = self.latency.get(call.shard_id, 0.0)
        fault = self.faults.get(call.shard_id)
        if fault is not None:
            return CallFailure(fault, latency)

        bucket = self.store.get(call.shard_id, {})
        instances = tuple(
            bucket[key]
            for key in sorted(bucket)
            if call.range.contains(key)
        )
        response = ShardResponse(
            shard_id=call.shard_id,
            dir_version=call.dir_version,
            kind=ResponseKind.INSTANCES if instances else ResponseKind.EMPTY,
            instances=instances,
            status="ok",
        )
        return CallResponse(response, latency)
