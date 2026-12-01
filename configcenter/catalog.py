"""Instance directory and the effective-value resolver.

Key syntax
----------
A key is a dotted path such as ``http.timeout_ms``.

Precedence (strict, most specific wins)
---------------------------------------
1. ``instance`` layer -- a value overridden for exactly one instance
2. ``group`` layer    -- one value shared by every instance in a group
3. ``global`` layer   -- the default for every instance

A layer that does not mention a key does not participate; it never shadows a
lower layer with an empty value.  Ties cannot happen because instance ids and
group names are unique and a mutation can only touch exactly one layer.
"""

from __future__ import annotations

import copy
import json
from typing import Any, Dict, Iterator, List, Mapping, Optional, Tuple

from .errors import (
    InstanceExistsError,
    InstanceNotFoundError,
    InvalidMutationError,
)

GLOBAL_SCOPE = "global"
GROUP_SCOPE = "group"
INSTANCE_SCOPE = "instance"

#: The single source of truth for precedence, most specific first.
PRECEDENCE: Tuple[str, ...] = (INSTANCE_SCOPE, GROUP_SCOPE, GLOBAL_SCOPE)


def canonical_json(payload: Any) -> str:
    return json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def make_scope(
    scope: str, group: Optional[str] = None, instance: Optional[str] = None
) -> Tuple[str, Optional[str]]:
    """Return the immutable layer identity ``(scope, owner)``.

    ``owner`` is ``None`` for the global layer, the group name for a group
    layer and the instance id for an instance layer.
    """

    if scope == GLOBAL_SCOPE:
        if group is not None or instance is not None:
            raise InvalidMutationError(
                "a global mutation must not name a group or an instance"
            )
        return (GLOBAL_SCOPE, None)
    if scope == GROUP_SCOPE:
        if not group or not isinstance(group, str):
            raise InvalidMutationError("a group mutation requires a group name")
        if instance is not None:
            raise InvalidMutationError("a group mutation must not name an instance")
        return (GROUP_SCOPE, group)
    if scope == INSTANCE_SCOPE:
        if not instance or not isinstance(instance, str):
            raise InvalidMutationError("an instance mutation requires an instance id")
        if group is not None:
            raise InvalidMutationError("an instance mutation must not name a group")
        return (INSTANCE_SCOPE, instance)
    raise InvalidMutationError(
        f"unknown scope {scope!r}; expected 'global', 'group' or 'instance'"
    )


class Layer:
    """One override layer with deterministic content addressing."""

    __slots__ = ("scope", "owner", "values", "version")

    def __init__(self, scope: str, owner: Optional[str]) -> None:
        self.scope = scope
        self.owner = owner
        self.values: Dict[str, Any] = {}
        self.version = 0

    def clone(self) -> "Layer":
        other = Layer(self.scope, self.owner)
        other.values = copy.deepcopy(self.values)
        other.version = self.version
        return other

    def is_empty(self) -> bool:
        return not self.values


class CatalogSnapshot:
    """A frozen view of every override layer and every instance membership."""

    def __init__(
        self,
        layers: Mapping[Tuple[str, Optional[str]], Layer],
        instances: Mapping[str, Optional[str]],
        revision: int,
    ) -> None:
        self._layers = {key: layer.clone() for key, layer in layers.items()}
        self._instances = dict(instances)
        self.revision = revision

    # -- membership -----------------------------------------------------
    def instances(self) -> List[str]:
        return sorted(self._instances)

    def instance_ids(self) -> Tuple[str, ...]:
        return tuple(sorted(self._instances))

    def has_instance(self, instance_id: str) -> bool:
        return instance_id in self._instances

    def group_of(self, instance_id: str) -> Optional[str]:
        if instance_id not in self._instances:
            raise InstanceNotFoundError(f"unknown instance {instance_id!r}")
        return self._instances[instance_id]

    def membership(self) -> Dict[str, Optional[str]]:
        return dict(self._instances)

    # -- layers ---------------------------------------------------------
    def _layer(self, scope: str, owner: Optional[str]) -> Optional[Layer]:
        key = (scope, None if scope == GLOBAL_SCOPE else owner)
        return self._layers.get(key)

    def layer_values(self, scope: str, owner: Optional[str] = None) -> Dict[str, Any]:
        layer = self._layer(scope, owner)
        return {} if layer is None else copy.deepcopy(layer.values)

    def iter_layers(self) -> Iterator[Tuple[str, Optional[str], Dict[str, Any]]]:
        for (scope, owner), layer in sorted(
            self._layers.items(), key=lambda item: (item[0][0], item[0][1] or "")
        ):
            yield scope, owner, copy.deepcopy(layer.values)

    def clone_layers(self) -> Dict[Tuple[str, Optional[str]], Layer]:
        return {key: layer.clone() for key, layer in self._layers.items()}

    # -- resolution -----------------------------------------------------
    def defined_keys(self) -> List[str]:
        keys = set()
        for layer in self._layers.values():
            keys.update(layer.values)
        return sorted(keys)

    def resolve(self, instance_id: str, key: str) -> Any:
        """Return the effective value for one instance and one key.

        Raises :class:`KeyError` when no layer defines the key anywhere.
        """

        found, value, _source = self.resolve_with_source(instance_id, key)
        if not found:
            raise KeyError(key)
        return value

    def resolve_with_source(
        self, instance_id: str, key: str
    ) -> Tuple[bool, Any, Optional[str]]:
        """Return ``(found, value, winning_scope)`` for one instance/key."""

        if instance_id not in self._instances:
            raise InstanceNotFoundError(f"unknown instance {instance_id!r}")
        group = self._instances[instance_id]

        for scope in PRECEDENCE:
            if scope == INSTANCE_SCOPE:
                layer = self._layer(INSTANCE_SCOPE, instance_id)
            elif scope == GROUP_SCOPE:
                if group is None:
                    continue
                layer = self._layer(GROUP_SCOPE, group)
            else:
                layer = self._layer(GLOBAL_SCOPE, None)
            if layer is not None and key in layer.values:
                return True, copy.deepcopy(layer.values[key]), scope
        return False, None, None


class MutableCatalog:
    """Mutable builder used by the center; never exposed directly."""

    def __init__(self) -> None:
        self.layers: Dict[Tuple[str, Optional[str]], Layer] = {}
        self.instances: Dict[str, Optional[str]] = {}
        self.revision = 0

    @classmethod
    def from_snapshot(cls, snapshot: CatalogSnapshot) -> "MutableCatalog":
        catalog = cls()
        catalog.layers = snapshot.clone_layers()
        catalog.instances = snapshot.membership()
        catalog.revision = snapshot.revision
        return catalog

    def ensure_layer(self, scope: str, owner: Optional[str] = None) -> Layer:
        key = (scope, None if scope == GLOBAL_SCOPE else owner)
        layer = self.layers.get(key)
        if layer is None:
            layer = Layer(key[0], key[1])
            self.layers[key] = layer
        return layer

    def find_layer(self, scope: str, owner: Optional[str] = None) -> Optional[Layer]:
        """Look a layer up without creating it."""

        return self.layers.get((scope, None if scope == GLOBAL_SCOPE else owner))

    def bump_revision(self) -> int:
        self.revision += 1
        return self.revision

    def snapshot(self) -> CatalogSnapshot:
        return CatalogSnapshot(self.layers, self.instances, self.revision)

    def add_instance(self, instance_id: str, group: Optional[str]) -> None:
        if instance_id in self.instances:
            raise InstanceExistsError(f"instance {instance_id!r} already exists")
        self.instances[instance_id] = group

    def move_instance(self, instance_id: str, group: Optional[str]) -> None:
        if instance_id not in self.instances:
            raise InstanceNotFoundError(f"unknown instance {instance_id!r}")
        self.instances[instance_id] = group

    def remove_instance(self, instance_id: str) -> None:
        if instance_id not in self.instances:
            raise InstanceNotFoundError(f"unknown instance {instance_id!r}")
        del self.instances[instance_id]
