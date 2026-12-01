"""Preview objects: a draft evaluated against a frozen catalog snapshot."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import Any, Dict, List, Tuple

from .catalog import CatalogSnapshot
from .diff import (
    InstanceDelta,
    LayerChange,
    deltas_to_payload,
    describe_deltas,
    draft_digest,
)
from .draft import Draft


@dataclass
class Preview:
    """An evaluated draft plus the snapshot it was evaluated against."""

    preview_id: str
    draft: Draft
    base: CatalogSnapshot
    candidate: CatalogSnapshot
    deltas: Tuple[InstanceDelta, ...]
    layer_changes: Tuple[LayerChange, ...]
    created_at: str
    created_at_clock: datetime

    @property
    def base_revision(self) -> int:
        return self.base.revision

    @property
    def affected_instances(self) -> List[str]:
        return sorted({delta.instance_id for delta in self.deltas})

    @property
    def affected_keys(self) -> List[str]:
        return sorted({delta.key for delta in self.deltas})

    @property
    def has_effective_change(self) -> bool:
        return bool(self.deltas)

    def digest(self) -> str:
        return draft_digest(self.draft)

    def credential_targets(self) -> List[Dict[str, Any]]:
        from .credentials import target_records

        return target_records(self.deltas)

    def summary(self) -> Dict[str, Any]:
        return {
            "preview_id": self.preview_id,
            "description": self.draft.description,
            "created_at": self.created_at,
            "base_revision": self.base_revision,
            "mutations": len(self.draft),
            "affected_instances": self.affected_instances,
            "affected_keys": self.affected_keys,
            "deltas": deltas_to_payload(self.deltas),
            "layer_changes": [change.to_dict() for change in self.layer_changes],
        }

    def describe(self) -> List[str]:
        if not self.deltas:
            return ["preview produces no effective change for any live instance"]
        return describe_deltas(self.deltas)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "preview_id": self.preview_id,
            "description": self.draft.description,
            "draft": self.draft.to_dict(),
            "created_at": self.created_at,
            "base_revision": self.base_revision,
            "candidate_revision": self.candidate.revision,
            "deltas": deltas_to_payload(self.deltas),
            "layer_changes": [change.to_dict() for change in self.layer_changes],
            "affected_instances": self.affected_instances,
            "affected_keys": self.affected_keys,
        }
