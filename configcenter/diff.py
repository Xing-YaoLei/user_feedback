"""Differential engine: what *actually* changes for each live instance.

The unit of review is deliberately not "which layer keys were written" but
"which instances read a different effective value".  A write that is fully
shadowed by a higher-precedence layer produces no instance delta and therefore
needs no review, while a write to a shared layer produces one delta per
instance it reaches.

Comparison of an approved delta set with a freshly recomputed one only uses
the *actual difference*: instance id, key, presence and value before/after.
The owning group and the winning layer are display information; a concurrent
change that moves an instance or re-routes a key without changing the value it
reads must not invalidate an approval.
"""

from __future__ import annotations

import copy
import hashlib
from dataclasses import dataclass, field
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

from .catalog import CatalogSnapshot, MutableCatalog, canonical_json
from .draft import AddInstance, DeleteKey, Draft, MoveInstance, SetKey
from .errors import ConfigCenterError, InstanceExistsError, InstanceNotFoundError
from .values import canonical_value


class DraftConflictError(ConfigCenterError):
    """The draft cannot be applied to the current directory without conflict."""


class _Missing:
    __slots__ = ()

    def __repr__(self) -> str:  # pragma: no cover - debug helper
        return "<missing>"


_MISSING = _Missing()


@dataclass(frozen=True)
class InstanceDelta:
    """One instance's effective value before / after a draft."""

    instance_id: str
    key: str
    before_present: bool
    before: Any
    after_present: bool
    after: Any
    group: Optional[str] = None
    before_source: Optional[str] = None
    after_source: Optional[str] = None
    instance_added: bool = False

    def to_dict(self) -> Dict[str, Any]:
        return {
            "instance": self.instance_id,
            "group": self.group,
            "key": self.key,
            "before_present": self.before_present,
            "before": copy.deepcopy(self.before) if self.before_present else None,
            "after_present": self.after_present,
            "after": copy.deepcopy(self.after) if self.after_present else None,
            "before_source": self.before_source,
            "after_source": self.after_source,
            "instance_added": self.instance_added,
        }

    def describe(self) -> str:
        before = canonical_value(self.before) if self.before_present else "<unset>"
        after = canonical_value(self.after) if self.after_present else "<unset>"
        marker = " (new instance)" if self.instance_added else ""
        return f"{self.instance_id}.{self.key}: {before} -> {after}{marker}"


@dataclass(frozen=True)
class LayerChange:
    """One object write the draft performs in one layer."""

    scope: str
    owner: Optional[str]
    key: str
    before_present: bool
    before: Any
    after_present: bool
    after: Any

    def to_dict(self) -> Dict[str, Any]:
        return {
            "scope": self.scope,
            "owner": self.owner,
            "key": self.key,
            "before_present": self.before_present,
            "before": copy.deepcopy(self.before) if self.before_present else None,
            "after_present": self.after_present,
            "after": copy.deepcopy(self.after) if self.after_present else None,
        }


@dataclass
class ReviewReport:
    """How a freshly recomputed diff differs from the reviewed one."""

    reason: str
    extra: List[InstanceDelta] = field(default_factory=list)
    missing: List[InstanceDelta] = field(default_factory=list)
    before_changed: List[InstanceDelta] = field(default_factory=list)
    after_changed: List[InstanceDelta] = field(default_factory=list)
    new_instances: List[str] = field(default_factory=list)
    removed_instances: List[str] = field(default_factory=list)
    message: Optional[str] = None
    #: Set when the draft can no longer be applied at all (for example an
    #: instance it adds was concurrently created in a different group).
    conflict: bool = False

    @property
    def matched(self) -> bool:
        return not (
            self.conflict
            or self.extra
            or self.missing
            or self.before_changed
            or self.after_changed
            or self.new_instances
            or self.removed_instances
        )

    def to_dict(self) -> Dict[str, Any]:
        return {
            "reason": self.reason,
            "matched": self.matched,
            "conflict": self.conflict,
            "message": self.message,
            "extra": [delta.to_dict() for delta in self.extra],
            "missing": [delta.to_dict() for delta in self.missing],
            "before_changed": [delta.to_dict() for delta in self.before_changed],
            "after_changed": [delta.to_dict() for delta in self.after_changed],
            "new_instances": list(self.new_instances),
            "removed_instances": list(self.removed_instances),
        }

    def describe(self) -> List[str]:
        lines: List[str] = []
        if self.message:
            lines.append(self.message)
        for delta in self.extra:
            lines.append("newly affected: " + delta.describe())
        for delta in self.missing:
            lines.append("no longer affected: " + delta.describe())
        for delta in self.before_changed:
            lines.append("original value changed: " + delta.describe())
        for delta in self.after_changed:
            lines.append("target value changed: " + delta.describe())
        if self.new_instances:
            lines.append("instances newly affected: " + ", ".join(self.new_instances))
        if self.removed_instances:
            lines.append(
                "instances no longer affected: " + ", ".join(self.removed_instances)
            )
        return lines


def _delta_sort_key(delta: InstanceDelta) -> Tuple[str, str]:
    return (delta.instance_id, delta.key)


def compute_instance_deltas(
    base: CatalogSnapshot, candidate: CatalogSnapshot
) -> List[InstanceDelta]:
    """Effective value differences per live instance, in stable order."""

    keys: Sequence[str] = sorted(set(base.defined_keys()) | set(candidate.defined_keys()))
    base_ids = set(base.instance_ids())
    candidate_ids = set(candidate.instance_ids())
    common = sorted(base_ids & candidate_ids)
    added = sorted(candidate_ids - base_ids)

    deltas: List[InstanceDelta] = []

    for instance_id in common:
        group = candidate.group_of(instance_id)
        for key in keys:
            before_present, before, before_source = base.resolve_with_source(
                instance_id, key
            )
            after_present, after, after_source = candidate.resolve_with_source(
                instance_id, key
            )
            if before_present != after_present:
                differs = True
            elif before_present and canonical_value(before) != canonical_value(after):
                differs = True
            else:
                differs = False
            if not differs:
                continue
            deltas.append(
                InstanceDelta(
                    instance_id=instance_id,
                    key=key,
                    before_present=before_present,
                    before=before,
                    after_present=after_present,
                    after=after,
                    group=group,
                    before_source=before_source,
                    after_source=after_source,
                    instance_added=False,
                )
            )

    for instance_id in added:
        group = candidate.group_of(instance_id)
        for key in keys:
            after_present, after, after_source = candidate.resolve_with_source(
                instance_id, key
            )
            if not after_present:
                continue
            deltas.append(
                InstanceDelta(
                    instance_id=instance_id,
                    key=key,
                    before_present=False,
                    before=None,
                    after_present=True,
                    after=after,
                    group=group,
                    before_source=None,
                    after_source=after_source,
                    instance_added=True,
                )
            )

    deltas.sort(key=_delta_sort_key)
    return deltas


def compute_layer_changes(
    base: CatalogSnapshot, candidate: CatalogSnapshot
) -> List[LayerChange]:
    """Every layer/key write that differs between the two snapshots."""

    layers: List[Tuple[str, Optional[str]]] = [
        (scope, owner) for scope, owner, _values in base.iter_layers()
    ]
    for scope, owner, _values in candidate.iter_layers():
        if (scope, owner) not in layers:
            layers.append((scope, owner))

    changes: List[LayerChange] = []
    for scope, owner in sorted(layers, key=lambda item: (item[0], item[1] or "")):
        base_values = base.layer_values(scope, owner)
        candidate_values = candidate.layer_values(scope, owner)
        for key in sorted(set(base_values) | set(candidate_values)):
            before_present = key in base_values
            after_present = key in candidate_values
            if before_present and after_present:
                if canonical_value(base_values[key]) == canonical_value(
                    candidate_values[key]
                ):
                    continue
            changes.append(
                LayerChange(
                    scope=scope,
                    owner=owner,
                    key=key,
                    before_present=before_present,
                    before=base_values.get(key),
                    after_present=after_present,
                    after=candidate_values.get(key),
                )
            )
    return changes


def draft_digest(draft: Draft) -> str:
    """Stable digest of the exact mutations a credential is bound to."""

    return hashlib.sha256(canonical_json(draft.to_dict()).encode("utf-8")).hexdigest()


def apply_draft(
    base: CatalogSnapshot, draft: Draft, *, mode: str = "preview"
) -> MutableCatalog:
    """Apply a draft's absolute mutations on top of ``base``.

    ``mode="preview"`` rejects a draft that does not fit the current
    directory (adding an existing instance, moving an unknown one).
    ``mode="publish"`` re-applies the same absolute writes and tolerates an
    instance that a concurrent actor already created in the intended group.
    ``mode="rebase"`` never raises on directory conflicts; it skips the
    membership operation that no longer fits so that a fresh difference can
    still be computed for the reviewer.
    """

    if mode not in ("preview", "publish", "rebase"):
        raise ValueError(f"unknown apply mode {mode!r}")

    catalog = MutableCatalog.from_snapshot(base)

    for mutation in draft.mutations:
        if isinstance(mutation, SetKey):
            layer = catalog.ensure_layer(mutation.scope, mutation.owner)
            layer.values[mutation.key] = copy.deepcopy(mutation.value)
            layer.version += 1
        elif isinstance(mutation, DeleteKey):
            existing = catalog.find_layer(mutation.scope, mutation.owner)
            if existing is not None and mutation.key in existing.values:
                del existing.values[mutation.key]
                existing.version += 1
        elif isinstance(mutation, AddInstance):
            existing = catalog.instances.get(mutation.instance_id, _MISSING)
            if existing is _MISSING:
                catalog.instances[mutation.instance_id] = mutation.group
            elif mode == "preview":
                raise InstanceExistsError(
                    f"cannot add instance {mutation.instance_id!r}: it already exists"
                )
            elif mode == "rebase":
                continue
            elif existing != mutation.group:
                raise DraftConflictError(
                    f"instance {mutation.instance_id!r} was concurrently created "
                    f"in group {existing!r}, but the draft expects {mutation.group!r}"
                )
        elif isinstance(mutation, MoveInstance):
            if mutation.instance_id not in catalog.instances:
                if mode == "rebase":
                    continue
                raise InstanceNotFoundError(
                    f"cannot move instance {mutation.instance_id!r}: it does not exist"
                )
            if catalog.instances[mutation.instance_id] != mutation.group:
                catalog.instances[mutation.instance_id] = mutation.group
        else:  # pragma: no cover - Draft validates its mutations
            raise DraftConflictError(f"unsupported mutation {mutation!r}")

    return catalog


def _affected_instances(deltas: Iterable[InstanceDelta]) -> set[str]:
    return {delta.instance_id for delta in deltas}


def compare_deltas(
    expected: Iterable[InstanceDelta],
    actual: Iterable[InstanceDelta],
    *,
    reason: str = "difference_changed",
    message: Optional[str] = None,
) -> ReviewReport:
    """Categorise the ways ``actual`` differs from the reviewed ``expected``."""

    expected_list = list(expected)
    actual_list = list(actual)
    expected_by_object = {(delta.instance_id, delta.key): delta for delta in expected_list}
    actual_by_object = {(delta.instance_id, delta.key): delta for delta in actual_list}

    before_changed: List[InstanceDelta] = []
    after_changed: List[InstanceDelta] = []
    for object_id, expected_delta in expected_by_object.items():
        actual_delta = actual_by_object.get(object_id)
        if actual_delta is None:
            continue
        if (
            expected_delta.before_present != actual_delta.before_present
            or (
                expected_delta.before_present
                and canonical_value(expected_delta.before)
                != canonical_value(actual_delta.before)
            )
        ):
            before_changed.append(actual_delta)
        if (
            expected_delta.after_present != actual_delta.after_present
            or (
                expected_delta.after_present
                and canonical_value(expected_delta.after)
                != canonical_value(actual_delta.after)
            )
        ):
            after_changed.append(actual_delta)

    # An object that is present on both sides is described by the value
    # comparison above; only genuinely added / dropped objects are extra /
    # missing.  This keeps the report precise instead of triple-listing one
    # object whose "after" value drifted.
    extra = [
        delta
        for object_id, delta in actual_by_object.items()
        if object_id not in expected_by_object
    ]
    missing = [
        delta
        for object_id, delta in expected_by_object.items()
        if object_id not in actual_by_object
    ]

    # An extra / missing delta on an instance already known to the reviewer is
    # reported as a changed difference.  Only instances that were not part of
    # the approved set at all count as newly / no-longer affected.
    expected_instances = _affected_instances(expected_list)
    actual_instances = _affected_instances(actual_list)
    new_instances = sorted(actual_instances - expected_instances)
    removed_instances = sorted(expected_instances - actual_instances)

    return ReviewReport(
        reason=reason,
        extra=sorted(extra, key=_delta_sort_key),
        missing=sorted(missing, key=_delta_sort_key),
        before_changed=sorted(before_changed, key=_delta_sort_key),
        after_changed=sorted(after_changed, key=_delta_sort_key),
        new_instances=new_instances,
        removed_instances=removed_instances,
        message=message,
    )


def deltas_to_payload(deltas: Iterable[InstanceDelta]) -> List[Dict[str, Any]]:
    return [delta.to_dict() for delta in deltas]


def describe_deltas(deltas: Iterable[InstanceDelta]) -> List[str]:
    return [delta.describe() for delta in deltas]
