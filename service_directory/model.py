"""Value types used by the service directory.

The directory treats an instance's *identity* as its stable key.  Two
:class:`Instance` objects with the same identity are considered the same
service even if their payloads differ; this is what makes the deduplication
and change-notification rules well defined.
"""

from __future__ import annotations

from dataclasses import dataclass
from types import MappingProxyType
from typing import Any, Iterable, Mapping


class Instance:
    """A real service instance, keyed by a stable identity.

    Parameters
    ----------
    identity:
        Stable, non-empty string identifying the service.  The identity is
        what the resolver merges on.
    payload:
        Optional read-only metadata attached to the instance, given either as
        a mapping or as keyword arguments.  Payload does not participate in
        membership computation.
    """

    __slots__ = ("_identity", "_payload")

    def __init__(
        self,
        identity: str,
        payload: Mapping[str, Any] | None = None,
        **extra: Any,
    ) -> None:
        if not isinstance(identity, str) or not identity:
            raise ValueError("instance identity must be a non-empty string")
        if payload is None:
            combined = dict(extra)
        else:
            combined = {**dict(payload), **extra}
        self._identity = identity
        self._payload = MappingProxyType(combined)

    @property
    def identity(self) -> str:
        return self._identity

    @property
    def payload(self) -> Mapping[str, Any]:
        return self._payload

    def __eq__(self, other: object) -> bool:
        if isinstance(other, Instance):
            return self._identity == other._identity
        return NotImplemented

    def __hash__(self) -> int:
        return hash((Instance, self._identity))

    def __repr__(self) -> str:
        return f"Instance({self._identity!r})"

    def describe(self) -> str:
        return f"instance {self._identity!r}"


@dataclass(frozen=True, slots=True)
class AliasRef:
    """A reference from one alias to another alias."""

    name: str

    def __post_init__(self) -> None:
        if not isinstance(self.name, str) or not self.name:
            raise ValueError("alias reference name must be a non-empty string")

    def describe(self) -> str:
        return f"alias {self.name!r}"


@dataclass(frozen=True, slots=True)
class InstanceRef:
    """A reference from an alias to a real service instance."""

    identity: str

    def __post_init__(self) -> None:
        if not isinstance(self.identity, str) or not self.identity:
            raise ValueError("instance reference identity must be a non-empty string")

    def describe(self) -> str:
        return f"instance {self.identity!r}"


Reference = AliasRef | InstanceRef


def normalize_reference(value: Reference | Instance) -> Reference:
    """Coerce an :class:`Instance` into an :class:`InstanceRef`.

    Plain strings are deliberately *not* accepted: a bare ``"foo"`` is
    ambiguous between an alias name and an instance identity, and silently
    choosing one would make configurations fragile.
    """

    if isinstance(value, (AliasRef, InstanceRef)):
        return value
    if isinstance(value, Instance):
        return InstanceRef(value.identity)
    raise TypeError(
        "references must be AliasRef, InstanceRef or Instance; "
        f"got {type(value).__name__}"
    )


class MemberList(tuple):
    """Immutable, deterministic sequence of the instances an alias resolves to.

    The directory hands out one :class:`MemberList` object per alias and
    reuses that exact object for as long as the membership stays the same.
    Subscribers can therefore keep a previously received list and treat it
    as still current when they are not notified about a change.
    """

    __slots__ = ()

    def __new__(cls, instances: Iterable[Instance] = ()) -> MemberList:
        return super().__new__(cls, tuple(instances))

    @property
    def identities(self) -> tuple[str, ...]:
        return tuple(item.identity for item in self)

    def contains_identity(self, identity: str) -> bool:
        return any(item.identity == identity for item in self)

    def by_identity(self) -> dict[str, Instance]:
        return {item.identity: item for item in self}

    def __repr__(self) -> str:
        return f"MemberList({list(self.identities)!r})"


EMPTY_MEMBERS: MemberList = MemberList()


@dataclass(frozen=True, slots=True)
class ChangeEvent:
    """Notification describing the final membership change of one alias.

    ``added`` and ``removed`` are instances that entered or left the alias's
    *final* transitive membership, compared with the previously committed
    state.  A node that is still reachable through another path is therefore
    not reported as removed.
    """

    alias: str
    added: MemberList
    removed: MemberList
    members: MemberList
    previous: MemberList

    @property
    def is_empty(self) -> bool:
        return not self.added and not self.removed
