"""Domain model for delegated service registration.

The graph is a tree of :class:`Delegation` nodes (authorization instances)
rooted at the catalog root allocation.  Every :class:`Registration` (a concrete
service instance with a callable endpoint) is bound to exactly one delegation
*instance* via ``authorization_id``.  Binding to an instance -- not to a group
name -- is what makes re-authorization require explicit re-registration.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from enum import Enum
from typing import Any

from .scope import Prefix, TimeWindow


class GrantStatus(str, Enum):
    """Lifecycle state of a delegation (authorization) instance."""

    ACTIVE = "active"
    REVOKED = "revoked"
    EXPIRED = "expired"


class RegistrationStatus(str, Enum):
    """Lifecycle state of a registered service instance."""

    ACTIVE = "active"
    REMOVED = "removed"


class RemovalReason(str, Enum):
    """Why an instance left the discoverable catalog."""

    DELEGATION_REVOKED = "delegation_revoked"
    REGISTRATION_REVOKED = "registration_revoked"
    EXPIRED = "expired"


@dataclass(frozen=True)
class InstanceIdentity:
    """Stable identity of a concrete registered service instance.

    This is the payload observers receive when instances are actually removed.
    ``instance_id`` is the catalog-wide unique registration id; the remaining
    fields give the human-readable service / prefix / endpoint coordinates.
    """

    instance_id: str
    service_name: str
    prefix: str
    endpoint: str

    def as_dict(self) -> dict[str, Any]:
        return {
            "instance_id": self.instance_id,
            "service_name": self.service_name,
            "prefix": self.prefix,
            "endpoint": self.endpoint,
        }


@dataclass
class Delegation:
    """One delegation/authorization instance in the chain.

    A root allocation (catalog -> team) has ``parent_id=None`` and
    ``delegator=ROOT_PRINCIPAL``.  A further narrowed delegation points at the
    parent instance it was carved out of.
    """

    id: str
    delegator: str
    delegatee: str
    prefix: Prefix
    valid_from: datetime | None
    valid_until: datetime | None
    parent_id: str | None
    depth: int
    created_at: datetime
    status: GrantStatus = GrantStatus.ACTIVE
    revoked_at: datetime | None = None
    revoke_reason: str | None = None

    def window(self) -> TimeWindow:
        return TimeWindow(self.valid_from, self.valid_until)

    def is_active_at(self, instant: datetime) -> bool:
        return self.status == GrantStatus.ACTIVE and self.window().contains(instant)

    def as_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "delegator": self.delegator,
            "delegatee": self.delegatee,
            "prefix": str(self.prefix),
            "valid_from": self.valid_from.isoformat() if self.valid_from else None,
            "valid_until": self.valid_until.isoformat() if self.valid_until else None,
            "parent_id": self.parent_id,
            "depth": self.depth,
            "created_at": self.created_at.isoformat(),
            "status": self.status.value,
            "revoked_at": self.revoked_at.isoformat() if self.revoked_at else None,
            "revoke_reason": self.revoke_reason,
        }


@dataclass
class Registration:
    """A registered service instance backed by one delegation instance."""

    id: str
    service_name: str
    prefix: Prefix
    endpoint: str
    authorization_id: str
    owner: str
    valid_from: datetime | None
    valid_until: datetime | None
    created_at: datetime
    status: RegistrationStatus = RegistrationStatus.ACTIVE
    removed_at: datetime | None = None
    removal_reason: str | None = None
    removal_source_id: str | None = None

    def identity(self) -> InstanceIdentity:
        return InstanceIdentity(
            instance_id=self.id,
            service_name=self.service_name,
            prefix=str(self.prefix),
            endpoint=self.endpoint,
        )

    def window(self) -> TimeWindow:
        return TimeWindow(self.valid_from, self.valid_until)

    def as_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "service_name": self.service_name,
            "prefix": str(self.prefix),
            "endpoint": self.endpoint,
            "authorization_id": self.authorization_id,
            "owner": self.owner,
            "valid_from": self.valid_from.isoformat() if self.valid_from else None,
            "valid_until": self.valid_until.isoformat() if self.valid_until else None,
            "created_at": self.created_at.isoformat(),
            "status": self.status.value,
            "removed_at": self.removed_at.isoformat() if self.removed_at else None,
            "removal_reason": self.removal_reason,
            "removal_source_id": self.removal_source_id,
        }


@dataclass(frozen=True)
class RemovedInstance:
    """A single instance that was actually removed by one catalog operation."""

    identity: InstanceIdentity
    reason: str
    removed_at: datetime
    source_id: str | None = None

    def as_dict(self) -> dict[str, Any]:
        return {
            "identity": self.identity.as_dict(),
            "reason": self.reason,
            "removed_at": self.removed_at.isoformat(),
            "source_id": self.source_id,
        }


@dataclass
class RemovalEvent:
    """Published to observers whenever one or more instances leave the catalog.

    ``identities`` contains exactly the identities of instances transitioned
    from live to removed by the operation that produced this event -- never
    instances that were already gone.
    """

    removed_at: datetime
    reason: str
    removals: list[RemovedInstance] = field(default_factory=list)
    source_id: str | None = None
    event_id: str | None = None

    @property
    def identities(self) -> tuple[InstanceIdentity, ...]:
        return tuple(item.identity for item in self.removals)

    def __len__(self) -> int:
        return len(self.removals)

    def __iter__(self):
        return iter(self.removals)

    def as_dict(self) -> dict[str, Any]:
        return {
            "event_id": self.event_id,
            "removed_at": self.removed_at.isoformat(),
            "reason": self.reason,
            "source_id": self.source_id,
            "removals": [item.as_dict() for item in self.removals],
        }


@dataclass(frozen=True)
class CallableEndpoint:
    """A discoverable, callable endpoint view of a live registration."""

    instance_id: str
    service_name: str
    prefix: str
    endpoint: str
    owner: str
    authorization_id: str
    valid_from: datetime | None = None
    valid_until: datetime | None = None

    def identity(self) -> InstanceIdentity:
        return InstanceIdentity(
            instance_id=self.instance_id,
            service_name=self.service_name,
            prefix=self.prefix,
            endpoint=self.endpoint,
        )

    def as_dict(self) -> dict[str, Any]:
        return {
            "instance_id": self.instance_id,
            "service_name": self.service_name,
            "prefix": self.prefix,
            "endpoint": self.endpoint,
            "owner": self.owner,
            "authorization_id": self.authorization_id,
            "valid_from": self.valid_from.isoformat() if self.valid_from else None,
            "valid_until": self.valid_until.isoformat() if self.valid_until else None,
        }
