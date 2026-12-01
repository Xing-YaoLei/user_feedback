"""Immutable change drafts.

A draft is a list of absolute mutations (set / delete a key in one layer, add
or move an instance).  Drafts deliberately store *absolute* target values, so
the same draft can be re-applied to a newer catalog at publish time: only the
objects named by the draft are written, and every concurrent change to other
objects survives.

Draft values are copied at construction time; mutating the caller's object
afterwards cannot alter the draft.
"""

from __future__ import annotations

import copy
from dataclasses import dataclass
from typing import Any, Dict, Iterable, Optional, Tuple

from .catalog import (
    GLOBAL_SCOPE,
    GROUP_SCOPE,
    INSTANCE_SCOPE,
    make_scope,
)
from .errors import InvalidMutationError
from .values import DELETE, normalize_value


@dataclass(frozen=True)
class SetKey:
    """Write one key in exactly one layer."""

    scope: str
    key: str
    value: Any
    owner: Optional[str] = None

    def __post_init__(self) -> None:
        if not isinstance(self.key, str) or not self.key.strip():
            raise InvalidMutationError("a key must be a non-empty string")
        scope, owner = make_scope(
            self.scope,
            group=self.owner if self.scope == GROUP_SCOPE else None,
            instance=self.owner if self.scope == INSTANCE_SCOPE else None,
        )
        if self.value is DELETE:
            raise InvalidMutationError(
                "SetKey cannot hold the DELETE sentinel; use DeleteKey instead"
            )
        object.__setattr__(self, "scope", scope)
        object.__setattr__(self, "owner", owner)
        object.__setattr__(self, "value", normalize_value(self.value))

    @property
    def layer(self) -> Tuple[str, Optional[str]]:
        return (self.scope, self.owner)

    def describe(self) -> Dict[str, Any]:
        return {
            "op": "set",
            "scope": self.scope,
            "owner": self.owner,
            "key": self.key,
            "value": copy.deepcopy(self.value),
        }


@dataclass(frozen=True)
class DeleteKey:
    """Remove one key from one layer."""

    scope: str
    key: str
    owner: Optional[str] = None

    def __post_init__(self) -> None:
        if not isinstance(self.key, str) or not self.key.strip():
            raise InvalidMutationError("a key must be a non-empty string")
        scope, owner = make_scope(
            self.scope,
            group=self.owner if self.scope == GROUP_SCOPE else None,
            instance=self.owner if self.scope == INSTANCE_SCOPE else None,
        )
        object.__setattr__(self, "scope", scope)
        object.__setattr__(self, "owner", owner)

    @property
    def layer(self) -> Tuple[str, Optional[str]]:
        return (self.scope, self.owner)

    def describe(self) -> Dict[str, Any]:
        return {
            "op": "delete",
            "scope": self.scope,
            "owner": self.owner,
            "key": self.key,
        }


@dataclass(frozen=True)
class AddInstance:
    """Add an instance (optionally into a group) as part of the draft."""

    instance_id: str
    group: Optional[str] = None

    def __post_init__(self) -> None:
        if not isinstance(self.instance_id, str) or not self.instance_id.strip():
            raise InvalidMutationError("an instance id must be a non-empty string")
        if self.group is not None and (
            not isinstance(self.group, str) or not self.group.strip()
        ):
            raise InvalidMutationError("a group name must be a non-empty string")

    def describe(self) -> Dict[str, Any]:
        return {"op": "add_instance", "instance": self.instance_id, "group": self.group}


@dataclass(frozen=True)
class MoveInstance:
    """Move an existing instance into another group (``None`` = ungrouped)."""

    instance_id: str
    group: Optional[str] = None

    def __post_init__(self) -> None:
        if not isinstance(self.instance_id, str) or not self.instance_id.strip():
            raise InvalidMutationError("an instance id must be a non-empty string")
        if self.group is not None and (
            not isinstance(self.group, str) or not self.group.strip()
        ):
            raise InvalidMutationError("a group name must be a non-empty string")

    def describe(self) -> Dict[str, Any]:
        return {"op": "move_instance", "instance": self.instance_id, "group": self.group}


Mutation = SetKey | DeleteKey | AddInstance | MoveInstance

_VALID_SCOPES = (GLOBAL_SCOPE, GROUP_SCOPE, INSTANCE_SCOPE)


def _resolve_layer(
    scope: str, group: Optional[str], instance: Optional[str]
) -> Tuple[str, Optional[str]]:
    return make_scope(scope, group=group, instance=instance)


class Draft:
    """An ordered, immutable list of mutations that can be previewed."""

    __slots__ = ("_mutations", "description")

    def __init__(
        self,
        mutations: Iterable[Mutation] = (),
        *,
        description: Optional[str] = None,
    ) -> None:
        self._mutations = tuple(mutations)
        for mutation in self._mutations:
            if not isinstance(mutation, (SetKey, DeleteKey, AddInstance, MoveInstance)):
                raise InvalidMutationError(
                    f"unsupported draft mutation {mutation!r}"
                )
        self.description = description

    # -- builder API ----------------------------------------------------
    def set(
        self,
        key: str,
        value: Any,
        *,
        scope: str = GLOBAL_SCOPE,
        group: Optional[str] = None,
        instance: Optional[str] = None,
    ) -> "Draft":
        layer_scope, owner = _resolve_layer(scope, group, instance)
        if value is DELETE:
            self._mutations += (DeleteKey(layer_scope, key, owner),)
            return self
        self._mutations += (SetKey(layer_scope, key, value, owner),)
        return self

    def delete(
        self,
        key: str,
        *,
        scope: str = GLOBAL_SCOPE,
        group: Optional[str] = None,
        instance: Optional[str] = None,
    ) -> "Draft":
        layer_scope, owner = _resolve_layer(scope, group, instance)
        self._mutations += (DeleteKey(layer_scope, key, owner),)
        return self

    def add_instance(self, instance_id: str, group: Optional[str] = None) -> "Draft":
        self._mutations += (AddInstance(instance_id, group),)
        return self

    def move_instance(self, instance_id: str, group: Optional[str] = None) -> "Draft":
        self._mutations += (MoveInstance(instance_id, group),)
        return self

    def extend(self, other: "Draft") -> "Draft":
        if not isinstance(other, Draft):
            raise TypeError("drafts can only be extended with another Draft")
        self._mutations += other._mutations
        return self

    # -- inspection -----------------------------------------------------
    @property
    def mutations(self) -> Tuple[Mutation, ...]:
        return self._mutations

    def is_empty(self) -> bool:
        return not self._mutations

    def target_layers(self) -> Tuple[Tuple[str, Optional[str]], ...]:
        layers = []
        for mutation in self._mutations:
            if isinstance(mutation, (SetKey, DeleteKey)):
                if mutation.layer not in layers:
                    layers.append(mutation.layer)
        return tuple(layers)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "description": self.description,
            "mutations": [mutation.describe() for mutation in self._mutations],
        }

    @classmethod
    def from_dict(cls, payload: Dict[str, Any]) -> "Draft":
        """Rebuild a draft from :meth:`to_dict` output.

        Used by credentials, which carry the approved mutations inline so that
        publishing does not depend on preview state living in memory.
        """

        if not isinstance(payload, dict):
            raise InvalidMutationError("a serialized draft must be an object")
        raw_mutations = payload.get("mutations", [])
        if not isinstance(raw_mutations, list):
            raise InvalidMutationError("a serialized draft needs a mutation list")
        mutations: list[Mutation] = []
        for entry in raw_mutations:
            if not isinstance(entry, dict):
                raise InvalidMutationError("each mutation must be an object")
            op = entry.get("op")
            if op == "set":
                mutations.append(
                    SetKey(
                        entry["scope"],
                        entry["key"],
                        entry["value"],
                        entry.get("owner"),
                    )
                )
            elif op == "delete":
                mutations.append(
                    DeleteKey(entry["scope"], entry["key"], entry.get("owner"))
                )
            elif op == "add_instance":
                mutations.append(
                    AddInstance(entry["instance"], entry.get("group"))
                )
            elif op == "move_instance":
                mutations.append(
                    MoveInstance(entry["instance"], entry.get("group"))
                )
            else:
                raise InvalidMutationError(f"unknown serialized mutation {op!r}")
        return cls(mutations, description=payload.get("description"))

    def __len__(self) -> int:
        return len(self._mutations)

    def __repr__(self) -> str:  # pragma: no cover - debug helper
        return f"Draft({len(self._mutations)} mutations, description={self.description!r})"


def merge(*drafts: Draft, description: Optional[str] = None) -> Draft:
    combined: list[Mutation] = []
    for draft in drafts:
        combined.extend(draft.mutations)
    return Draft(combined, description=description)


def single_set(
    key: str,
    value: Any,
    *,
    scope: str = GLOBAL_SCOPE,
    group: Optional[str] = None,
    instance: Optional[str] = None,
    description: Optional[str] = None,
) -> Draft:
    draft = Draft(description=description)
    draft.set(key, value, scope=scope, group=group, instance=instance)
    return draft
