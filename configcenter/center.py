"""The configuration center: preview, approval and publish entry points.

Typical flow
------------
::

    center = ConfigCenter.build(
        global_config={"http.timeout_ms": 1000},
        groups={"prod": {"http.timeout_ms": 1500}},
        instances={"api-1": "prod", "api-2": "prod"},
    )

    draft = center.draft(description="raise timeout")
    draft.set("http.timeout_ms", 2000, scope="group", group="prod")

    preview = center.preview(draft)          # what each live instance will read
    credential = center.approve(preview, reviewer="alice")

    result = center.publish(credential)
    result.status                            # "published" -> live reads changed

If anything relevant changed between approval and publish -- a new instance
that the draft would also affect, or a different original value -- publish is
refused, nothing is written, live instances keep reading the previous
effective configuration, and a *new* preview with the freshly computed
difference is returned for review.
"""

from __future__ import annotations

import copy
import os
import uuid
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Dict, List, Mapping, Optional, Tuple, Union

from .catalog import (
    GLOBAL_SCOPE,
    GROUP_SCOPE,
    CatalogSnapshot,
    MutableCatalog,
)
from .clock import format_timestamp, resolve_clock
from .credentials import (
    ACTIVE,
    CONSUMED,
    Credential,
    REJECTED,
    build_credential,
    decode_token,
    records_digest,
    target_records,
)
from .diff import (
    DraftConflictError,
    ReviewReport,
    apply_draft,
    compare_deltas,
    compute_instance_deltas,
    compute_layer_changes,
    deltas_to_payload,
    draft_digest,
)
from .draft import Draft
from .errors import (
    ConfigCenterError,
    InstanceExistsError,
    InstanceNotFoundError,
    InvalidCredentialError,
    InvalidMutationError,
    PreviewNotFoundError,
    PreviewStateError,
)
from .preview import Preview
from .values import canonical_value, normalize_value

PUBLISHED = "published"
REJECTED_RESULT = "rejected"


@dataclass
class PublishResult:
    """Outcome of a publish attempt; always carries the exact object changes."""

    status: str
    credential_id: str
    preview_id: str
    revision: int
    approved: List[Dict[str, Any]] = field(default_factory=list)
    recomputed: List[Dict[str, Any]] = field(default_factory=list)
    review: Optional[ReviewReport] = None
    new_preview: Optional[Preview] = None
    message: str = ""

    @property
    def ok(self) -> bool:
        return self.status == PUBLISHED

    def to_dict(self) -> Dict[str, Any]:
        return {
            "status": self.status,
            "ok": self.ok,
            "credential_id": self.credential_id,
            "preview_id": self.preview_id,
            "revision": self.revision,
            "message": self.message,
            "approved": copy.deepcopy(self.approved),
            "recomputed": copy.deepcopy(self.recomputed),
            "review": None if self.review is None else self.review.to_dict(),
            "new_preview": None
            if self.new_preview is None
            else self.new_preview.to_dict(),
        }


class LiveConfig:
    """The read path used by running instances.

    Every attribute access resolves against the *current* committed snapshot.
    A publish swaps the snapshot reference in one assignment, so a reader can
    observe the configuration from before or after a publish, never a mix of
    the two, and a rejected publish leaves readers on the previous values.
    """

    def __init__(self, center: "ConfigCenter", instance_id: str) -> None:
        self._center = center
        self._instance_id = instance_id

    @property
    def instance_id(self) -> str:
        return self._instance_id

    def get(self, key: str, default: Any = None) -> Any:
        return self._center.effective(self._instance_id, key, default=default)

    def all(self) -> Dict[str, Any]:
        return self._center.effective_all(self._instance_id)

    def revision(self) -> int:
        return self._center.revision


class ConfigCenter:
    """In-memory configuration center with preview / publish semantics."""

    def __init__(
        self,
        *,
        clock: Optional[object] = None,
        secret: Optional[bytes] = None,
        credential_ttl_seconds: Optional[float] = None,
    ) -> None:
        self._clock = resolve_clock(clock)  # type: ignore[arg-type]
        self._secret = secret if secret is not None else os.urandom(32)
        self._credential_ttl = credential_ttl_seconds
        self._catalog = MutableCatalog()
        self._previews: Dict[str, Preview] = {}
        self._credentials: Dict[str, Credential] = {}
        self._audit: List[Dict[str, Any]] = []
        #: credential id -> outcome ("published" / "rejected").  Persisted so a
        #: token cannot be replayed after the center is reloaded in a new
        #: process.
        self._spent_credentials: Dict[str, str] = {}

    # -- construction helpers -------------------------------------------
    @classmethod
    def build(
        cls,
        *,
        global_config: Optional[Mapping[str, Any]] = None,
        groups: Optional[Mapping[str, Mapping[str, Any]]] = None,
        instances: Optional[Mapping[str, Optional[str]]] = None,
        clock: Optional[object] = None,
        secret: Optional[bytes] = None,
        credential_ttl_seconds: Optional[float] = None,
    ) -> "ConfigCenter":
        center = cls(
            clock=clock,
            secret=secret,
            credential_ttl_seconds=credential_ttl_seconds,
        )
        catalog = MutableCatalog()
        for key, value in (global_config or {}).items():
            catalog.ensure_layer(GLOBAL_SCOPE).values[key] = normalize_value(value)
        for group, values in (groups or {}).items():
            layer = catalog.ensure_layer(GROUP_SCOPE, group)
            for key, value in values.items():
                layer.values[key] = normalize_value(value)
        for instance_id, group in (instances or {}).items():
            if not isinstance(instance_id, str) or not instance_id.strip():
                raise InvalidMutationError("an instance id must be a non-empty string")
            catalog.instances[instance_id] = group
        catalog.revision = 1
        center._catalog = catalog
        return center

    # -- clock ----------------------------------------------------------
    def now(self) -> datetime:
        return self._clock()

    # -- directory ------------------------------------------------------
    def register_instance(
        self, instance_id: str, *, group: Optional[str] = None
    ) -> int:
        if not isinstance(instance_id, str) or not instance_id.strip():
            raise InvalidMutationError("an instance id must be a non-empty string")
        if group is not None and (not isinstance(group, str) or not group.strip()):
            raise InvalidMutationError("a group name must be a non-empty string")
        self._catalog.add_instance(instance_id, group)
        return self._commit()

    def move_instance(self, instance_id: str, group: Optional[str]) -> int:
        self._catalog.move_instance(instance_id, group)
        return self._commit()

    def unregister_instance(self, instance_id: str) -> int:
        self._catalog.remove_instance(instance_id)
        return self._commit()

    def instances(self) -> Dict[str, Optional[str]]:
        return self._snapshot().membership()

    def group_of(self, instance_id: str) -> Optional[str]:
        return self._snapshot().group_of(instance_id)

    # -- direct writes (concurrent actors / setup) ----------------------
    def set_value(
        self,
        key: str,
        value: Any,
        *,
        scope: str = GLOBAL_SCOPE,
        group: Optional[str] = None,
        instance: Optional[str] = None,
    ) -> int:
        draft = Draft().set(key, value, scope=scope, group=group, instance=instance)
        return self._apply_direct(draft)

    def delete_value(
        self,
        key: str,
        *,
        scope: str = GLOBAL_SCOPE,
        group: Optional[str] = None,
        instance: Optional[str] = None,
    ) -> int:
        draft = Draft().delete(key, scope=scope, group=group, instance=instance)
        return self._apply_direct(draft)

    def _apply_direct(self, draft: Draft) -> int:
        candidate = apply_draft(self._snapshot(), draft, mode="preview")
        self._catalog = candidate
        return self._commit()

    def _commit(self) -> int:
        self._catalog.bump_revision()
        return self._catalog.snapshot().revision

    # -- reads ----------------------------------------------------------
    def _snapshot(self) -> CatalogSnapshot:
        return self._catalog.snapshot()

    def snapshot(self) -> CatalogSnapshot:
        """An immutable copy of the current catalog (safe to keep)."""

        return self._snapshot()

    @property
    def revision(self) -> int:
        return self._catalog.revision

    def effective(self, instance_id: str, key: str, default: Any = None) -> Any:
        found, value, _source = self._snapshot().resolve_with_source(instance_id, key)
        return value if found else default

    def effective_with_source(
        self, instance_id: str, key: str
    ) -> Tuple[bool, Any, Optional[str]]:
        return self._snapshot().resolve_with_source(instance_id, key)

    def effective_all(self, instance_id: str) -> Dict[str, Any]:
        snapshot = self._snapshot()
        if not snapshot.has_instance(instance_id):
            raise InstanceNotFoundError(f"unknown instance {instance_id!r}")
        return {
            key: snapshot.resolve_with_source(instance_id, key)[1]
            for key in snapshot.defined_keys()
            if snapshot.resolve_with_source(instance_id, key)[0]
        }

    def live(self, instance_id: str) -> LiveConfig:
        if not self._snapshot().has_instance(instance_id):
            raise InstanceNotFoundError(f"unknown instance {instance_id!r}")
        return LiveConfig(self, instance_id)

    def layer_values(
        self, scope: str, owner: Optional[str] = None
    ) -> Dict[str, Any]:
        return self._snapshot().layer_values(scope, owner)

    # -- durable state (adapter boundary) -------------------------------
    def to_state(self) -> Dict[str, Any]:
        """Serialise the whole catalog (layers, directory, revision).

        Credentials carry their own signed mutations, so a pipeline can persist
        this state, reload it in another process and still publish a token.
        """

        snapshot = self._snapshot()
        layers = []
        for scope, owner, values in snapshot.iter_layers():
            layers.append(
                {
                    "scope": scope,
                    "owner": owner,
                    "values": {key: copy.deepcopy(values[key]) for key in sorted(values)},
                }
            )
        return {
            "format": "configcenter-state/1",
            "revision": snapshot.revision,
            "instances": snapshot.membership(),
            "layers": layers,
            "spent_credentials": dict(sorted(self._spent_credentials.items())),
        }

    @classmethod
    def from_state(
        cls,
        state: Mapping[str, Any],
        *,
        clock: Optional[object] = None,
        secret: Optional[bytes] = None,
        credential_ttl_seconds: Optional[float] = None,
    ) -> "ConfigCenter":
        if state.get("format") != "configcenter-state/1":
            raise ConfigCenterError(
                f"unsupported state format {state.get('format')!r}"
            )
        center = cls(
            clock=clock,
            secret=secret,
            credential_ttl_seconds=credential_ttl_seconds,
        )
        catalog = MutableCatalog()
        catalog.revision = int(state.get("revision", 0))
        for instance_id, group in (state.get("instances") or {}).items():
            catalog.instances[str(instance_id)] = group
        for entry in state.get("layers") or []:
            scope = entry["scope"]
            owner = entry.get("owner")
            layer = catalog.ensure_layer(scope, owner)
            for key, value in (entry.get("values") or {}).items():
                layer.values[key] = normalize_value(value)
            layer.version = max(layer.version, 1)
        center._catalog = catalog
        center._spent_credentials = dict(state.get("spent_credentials") or {})
        return center

    # -- drafting -------------------------------------------------------
    def draft(self, *, description: Optional[str] = None) -> Draft:
        return Draft(description=description)

    # -- preview --------------------------------------------------------
    def preview(self, draft: Draft) -> Preview:
        """Evaluate a draft against the current catalog without writing."""

        return self._preview(draft, mode="preview")

    def _preview(self, draft: Draft, *, mode: str) -> Preview:
        if not isinstance(draft, Draft):
            raise TypeError("preview() expects a Draft")
        base = self._snapshot()
        candidate = apply_draft(base, draft, mode=mode)
        deltas = compute_instance_deltas(base, candidate.snapshot())
        layer_changes = compute_layer_changes(base, candidate.snapshot())
        moment = self.now()
        preview = Preview(
            preview_id=uuid.uuid4().hex,
            # Snapshot the draft: mutations are frozen, so rebuilding the draft
            # from them freezes the preview against later builder calls.
            draft=Draft(draft.mutations, description=draft.description),
            base=base,
            candidate=candidate.snapshot(),
            deltas=tuple(deltas),
            layer_changes=tuple(layer_changes),
            created_at=format_timestamp(moment),
            created_at_clock=moment,
        )
        self._previews[preview.preview_id] = preview
        return preview

    def get_preview(self, preview_id: str) -> Preview:
        preview = self._previews.get(preview_id)
        if preview is None:
            raise PreviewNotFoundError(f"unknown preview {preview_id!r}")
        return preview

    def previews(self) -> List[Preview]:
        return list(self._previews.values())

    def preview_changed_since(self, preview: Preview) -> ReviewReport:
        """Recompute a preview's difference against the current catalog."""

        current = self._snapshot()
        try:
            candidate = apply_draft(current, preview.draft, mode="publish").snapshot()
        except (InstanceExistsError, InstanceNotFoundError, DraftConflictError) as exc:
            return ReviewReport(
                reason="directory_conflict",
                conflict=True,
                message=str(exc) or type(exc).__name__,
            )
        recomputed = compute_instance_deltas(current, candidate)
        return compare_deltas(
            preview.deltas,
            recomputed,
            reason="catalog_changed_before_publish",
            message="the catalog changed after this preview was produced",
        )

    # -- approval -------------------------------------------------------
    def approve(
        self,
        preview: Union[Preview, str],
        *,
        reviewer: str,
        note: Optional[str] = None,
        ttl_seconds: Optional[float] = None,
        require_current: bool = False,
    ) -> Credential:
        """Issue a one-shot credential bound to this preview's exact diff."""

        if isinstance(preview, str):
            preview = self.get_preview(preview)
        if not isinstance(preview, Preview):
            raise TypeError("approve() expects a Preview or a preview id")
        if not isinstance(reviewer, str) or not reviewer.strip():
            raise InvalidMutationError("a reviewer name is required")
        if not preview.deltas:
            raise PreviewStateError(
                "this preview changes no live instance; there is nothing to approve"
            )
        if require_current:
            report = self.preview_changed_since(preview)
            if not report.matched:
                raise PreviewStateError(
                    "preview no longer matches the catalog: "
                    + "; ".join(report.describe())
                )

        effective_ttl = self._credential_ttl if ttl_seconds is None else ttl_seconds
        snapshot = self._snapshot()
        credential = build_credential(
            secret=self._secret,
            preview_id=preview.preview_id,
            draft_digest=preview.digest(),
            draft=preview.draft,
            deltas=preview.deltas,
            membership=snapshot.membership(),
            reviewer=reviewer,
            note=note,
            now=self.now(),
            ttl_seconds=effective_ttl,
            catalog_revision=snapshot.revision,
        )
        self._credentials[credential.credential_id] = credential
        self._record(
            "approved",
            credential_id=credential.credential_id,
            preview_id=preview.preview_id,
            reviewer=reviewer,
            affected_instances=credential.affected_instances,
            revision=snapshot.revision,
        )
        return credential

    def credential(self, credential_id: str) -> Credential:
        credential = self._credentials.get(credential_id)
        if credential is None:
            raise InvalidCredentialError(f"unknown credential {credential_id!r}")
        return credential

    def verify_token(self, token: str) -> Credential:
        """Decode and signature-check a credential token."""

        payload = decode_token(token, self._secret)
        from .credentials import CredentialPayload

        decoded = CredentialPayload.from_dict(payload)
        known = self._credentials.get(decoded.credential_id)
        if known is not None:
            if known.token != token:
                raise InvalidCredentialError(
                    "credential token does not match the issued credential"
                )
            return known
        state = self._spent_credentials.get(decoded.credential_id)
        credential = Credential(
            payload=decoded,
            token=token,
            state=REJECTED if state == REJECTED else (CONSUMED if state else ACTIVE),
        )
        self._credentials[decoded.credential_id] = credential
        return credential

    # -- publish --------------------------------------------------------
    def publish(
        self,
        credential: Union[Credential, str],
        *,
        reviewer: Optional[str] = None,
    ) -> PublishResult:
        """Apply a draft only if its *actual* difference is still the approved one.

        The difference is recomputed from the instance directory as it is at
        publish time.  When it matches the credential's binding the catalog is
        updated atomically and the credential is spent.  When it does not, no
        layer is written at all: the credential is invalidated, the exact
        object-level differences are recorded, and a fresh preview is returned
        so a reviewer can look at the new difference.
        """

        if isinstance(credential, str):
            credential = self.verify_token(credential)
        if not isinstance(credential, Credential):
            raise TypeError("publish() expects a Credential or a token string")

        now = self.now()
        credential.require_active(now)
        if reviewer is not None and reviewer != credential.payload.reviewer:
            raise InvalidCredentialError(
                "the publishing identity does not match the credential's reviewer"
            )

        draft = credential.rebuild_draft()
        if draft_digest(draft) != credential.payload.draft_digest:
            raise InvalidCredentialError(
                "credential mutations do not match their signed digest"
            )

        approved_delta_list = credential.approved_deltas()
        approved_records = target_records(approved_delta_list)
        if records_digest(approved_records) != credential.payload.targets_digest():
            raise InvalidCredentialError(
                "credential targets do not match their signed digest"
            )

        current = self._snapshot()
        conflict_text = ""
        candidate: Optional[MutableCatalog] = None
        try:
            candidate = apply_draft(current, draft, mode="publish")
        except (InstanceExistsError, InstanceNotFoundError, DraftConflictError) as exc:
            conflict_text = str(exc) or type(exc).__name__

        if candidate is not None:
            recomputed = compute_instance_deltas(current, candidate.snapshot())
            report = compare_deltas(
                credential.approved_deltas(),
                recomputed,
                reason="difference_changed_before_publish",
                message=(
                    "the draft's actual effect on the instance directory changed "
                    "since this preview was approved"
                ),
            )
        else:
            # The draft no longer fits the directory at all.  Compute the
            # rebased difference so the reviewer still sees real objects.
            rebased = apply_draft(current, draft, mode="rebase").snapshot()
            recomputed = compute_instance_deltas(current, rebased)
            report = ReviewReport(
                reason="directory_conflict",
                conflict=True,
                extra=[],
                message=conflict_text,
            )

        if report.matched:
            # Commit: build the final revision first, then swap one reference,
            # so a reader never observes the new data under the old revision.
            candidate.bump_revision()
            self._catalog = candidate
            credential.state = CONSUMED
            credential.consumed_at = format_timestamp(now)
            self._spent_credentials[credential.credential_id] = CONSUMED
            revision = candidate.revision
            changed = deltas_to_payload(recomputed)
            self._record(
                "published",
                credential_id=credential.credential_id,
                preview_id=credential.preview_id,
                revision=revision,
                changed=changed,
                affected_instances=sorted({delta.instance_id for delta in recomputed}),
            )
            return PublishResult(
                status=PUBLISHED,
                credential_id=credential.credential_id,
                preview_id=credential.preview_id,
                revision=revision,
                approved=approved_records,
                recomputed=changed,
                review=report,
                new_preview=None,
                message="published",
            )

        # Refusal path.  Nothing has been written: ``current`` is still live.
        credential.state = REJECTED
        credential.detail = "; ".join(report.describe()) or report.reason
        self._spent_credentials[credential.credential_id] = REJECTED
        fresh = self._preview(draft, mode="rebase")
        revision = self._catalog.revision
        self._record(
            "rejected",
            credential_id=credential.credential_id,
            preview_id=credential.preview_id,
            revision=revision,
            reason=report.reason,
            approved=approved_records,
            recomputed=deltas_to_payload(recomputed),
            review=report.to_dict(),
            new_preview_id=fresh.preview_id,
        )
        return PublishResult(
            status=REJECTED_RESULT,
            credential_id=credential.credential_id,
            preview_id=credential.preview_id,
            revision=revision,
            approved=approved_records,
            recomputed=deltas_to_payload(recomputed),
            review=report,
            new_preview=fresh,
            message="rejected: " + ("; ".join(report.describe()) or report.reason),
        )

    # -- audit ----------------------------------------------------------
    def _record(self, event: str, **details: Any) -> None:
        entry = {"event": event, "at": format_timestamp(self.now())}
        entry.update(details)
        self._audit.append(entry)

    def audit_log(self) -> List[Dict[str, Any]]:
        return copy.deepcopy(self._audit)

    def publish_attempts(self) -> List[Dict[str, Any]]:
        return [
            copy.deepcopy(entry)
            for entry in self._audit
            if entry["event"] in ("published", "rejected")
        ]


def describe_result(result: PublishResult) -> List[str]:
    """Human-readable summary of a publish attempt."""

    lines = [f"{result.status}: {result.message}"]
    if result.status == PUBLISHED:
        for record in result.recomputed:
            before = (
                canonical_value(record["before"])
                if record["before_present"]
                else "<unset>"
            )
            after = (
                canonical_value(record["after"])
                if record["after_present"]
                else "<unset>"
            )
            lines.append(f"  {record['instance']}.{record['key']}: {before} -> {after}")
    elif result.review is not None:
        lines.extend("  " + line for line in result.review.describe())
    return lines
