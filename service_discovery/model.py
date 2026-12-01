"""Core domain types: instances, parsed shard responses, and result labels."""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum

from .ranges import KeyRange


class ResponseKind(str, Enum):
    """Whether a successfully parsed shard response carries an empty answer."""

    EMPTY = "empty"
    INSTANCES = "instances"

    @property
    def is_empty(self) -> bool:
        return self is ResponseKind.EMPTY


class UnknownReason(str, Enum):
    """Machine-readable reasons why part of a query scope has no evidence."""

    TIMEOUT = "timeout"
    UNAVAILABLE = "unavailable"
    PROTOCOL_ERROR = "protocol_error"
    LATE_RESPONSE = "late_response"
    VERSION_MISMATCH = "version_mismatch"
    SHARD_MISMATCH = "shard_mismatch"
    NO_ASSIGNMENT = "no_assignment"


class QueryStatus(str, Enum):
    """High-level outcome of a discovery query.

    The caller can always tell a *confirmed empty* scope apart from an
    *unknown* one: only ``EMPTY_CONFIRMED`` means every relevant shard supplied
    qualified, same-version explicit-empty evidence.
    """

    EMPTY_CONFIRMED = "empty_confirmed"
    INSTANCES = "instances"
    PARTIAL = "partial"
    UNKNOWN = "unknown"

    @property
    def is_confirmed_empty(self) -> bool:
        return self is QueryStatus.EMPTY_CONFIRMED


@dataclass(frozen=True)
class Instance:
    """A single discovered service instance."""

    id: str
    address: str | None = None
    labels: dict[str, str] = field(default_factory=dict)

    def to_dict(self) -> dict:
        return {
            "id": self.id,
            "address": self.address,
            "labels": dict(self.labels),
        }


@dataclass(frozen=True)
class ShardResponse:
    """A parsed, validated shard response.

    ``kind == ResponseKind.EMPTY`` means the shard *explicitly* reported no
    instances (an ``"empty"`` status or a well-formed ``instances: []`` list).
    A timeout or a malformed payload never reaches this type as an empty
    response.
    """

    shard_id: str
    dir_version: int
    kind: ResponseKind
    instances: tuple[Instance, ...] = ()
    status: str | None = None

    @property
    def is_empty(self) -> bool:
        return self.kind is ResponseKind.EMPTY

    def to_dict(self) -> dict:
        return {
            "shard_id": self.shard_id,
            "dir_version": self.dir_version,
            "status": self.status or self.kind.value,
            "instances": [inst.to_dict() for inst in self.instances],
        }


@dataclass(frozen=True)
class InstanceObservation:
    """An instance together with the shard/range evidence that produced it."""

    instance: Instance
    shard_id: str
    range: KeyRange


@dataclass(frozen=True)
class UnknownRange:
    """A scope fragment that could not be resolved with qualified evidence."""

    range: KeyRange
    shard_id: str | None
    reasons: tuple[UnknownReason, ...]
    detail: str = ""

    def reason_codes(self) -> tuple[str, ...]:
        return tuple(reason.value for reason in self.reasons)


@dataclass(frozen=True)
class CacheHitInfo:
    """One fragment served from the negative-result cache."""

    shard_id: str
    requested_range: KeyRange
    reused_range: KeyRange
    evidence_version: int
    certificate_created_at: float


@dataclass(frozen=True)
class LateResponse:
    """A response that arrived after the query deadline and was not used."""

    shard_id: str
    range: KeyRange
    arrived_at: float
    response: ShardResponse


@dataclass(frozen=True)
class DiscardedEvidence:
    """A response that was received in time but failed qualification (e.g.
    wrong directory version or shard identity)."""

    shard_id: str | None
    range: KeyRange
    reasons: tuple[UnknownReason, ...]
    response: ShardResponse | None = None
    detail: str = ""
