"""Review credentials: signed, one-shot approvals bound to a concrete diff.

A credential is not a generic "permission to publish".  It is an HMAC-signed
statement of the exact instance-level differences a reviewer saw, including
the value before and after for every affected instance.  The signing key lives
in the configuration center, so a credential can be handed to a deploy
pipeline as an opaque token and still be tamper-evident when it comes back.
"""

from __future__ import annotations

import base64
import copy
import hashlib
import hmac
import json
import secrets
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import TYPE_CHECKING, Any, Dict, List, Mapping, Optional, Sequence

from .clock import format_timestamp
from .diff import InstanceDelta
from .errors import (
    CredentialConsumedError,
    CredentialStateError,
    InvalidCredentialError,
)

if TYPE_CHECKING:  # pragma: no cover - import cycle for type checkers only
    from .draft import Draft

PAYLOAD_VERSION = 1

ACTIVE = "active"
CONSUMED = "consumed"
REJECTED = "rejected"
EXPIRED = "expired"


def _b64encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _b64decode(text: str) -> bytes:
    padding = "=" * (-len(text) % 4)
    return base64.urlsafe_b64decode(text + padding)


def _canonical(payload: Dict[str, Any]) -> bytes:
    return json.dumps(
        payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False
    ).encode("utf-8")


def sign_payload(payload: Dict[str, Any], secret: bytes) -> str:
    return hmac.new(secret, _canonical(payload), hashlib.sha256).hexdigest()


def encode_token(payload: Dict[str, Any], secret: bytes) -> str:
    return _b64encode(_canonical(payload)) + "." + sign_payload(payload, secret)


def decode_token(token: str, secret: bytes) -> Dict[str, Any]:
    if not isinstance(token, str) or token.count(".") != 1:
        raise InvalidCredentialError("credential token is malformed")
    body, signature = token.split(".", 1)
    try:
        payload = json.loads(_b64decode(body).decode("utf-8"))
    except (ValueError, UnicodeDecodeError) as exc:
        raise InvalidCredentialError("credential token is not readable") from exc
    if not isinstance(payload, dict):
        raise InvalidCredentialError("credential token does not hold an object")
    expected = sign_payload(payload, secret)
    if not hmac.compare_digest(signature, expected):
        raise InvalidCredentialError(
            "credential signature does not match this configuration center"
        )
    return payload


def target_records(deltas: Sequence[InstanceDelta]) -> List[Dict[str, Any]]:
    """The precise binding: instance, key and before / after value."""

    records = []
    for delta in deltas:
        records.append(
            {
                "instance": delta.instance_id,
                "key": delta.key,
                "before_present": delta.before_present,
                "before": copy.deepcopy(delta.before) if delta.before_present else None,
                "after_present": delta.after_present,
                "after": copy.deepcopy(delta.after) if delta.after_present else None,
            }
        )
    return sorted(records, key=lambda item: (item["instance"], item["key"]))


def deltas_from_records(records: Sequence[Dict[str, Any]]) -> List[InstanceDelta]:
    deltas = []
    for record in records:
        deltas.append(
            InstanceDelta(
                instance_id=record["instance"],
                key=record["key"],
                before_present=bool(record["before_present"]),
                before=record.get("before"),
                after_present=bool(record["after_present"]),
                after=record.get("after"),
            )
        )
    return deltas


def records_digest(records: Sequence[Dict[str, Any]]) -> str:
    return hashlib.sha256(_canonical(list(records))).hexdigest()


@dataclass
class CredentialPayload:
    credential_id: str
    preview_id: str
    draft_digest: str
    reviewer: str
    note: Optional[str]
    issued_at: str
    expires_at: Optional[str]
    nonce: str
    catalog_revision: int
    targets: List[Dict[str, Any]]
    draft: Dict[str, Any] = field(default_factory=dict)
    membership: Dict[str, Optional[str]] = field(default_factory=dict)
    version: int = PAYLOAD_VERSION

    def to_dict(self) -> Dict[str, Any]:
        return {
            "version": self.version,
            "credential_id": self.credential_id,
            "preview_id": self.preview_id,
            "draft_digest": self.draft_digest,
            "reviewer": self.reviewer,
            "note": self.note,
            "issued_at": self.issued_at,
            "expires_at": self.expires_at,
            "nonce": self.nonce,
            "catalog_revision": self.catalog_revision,
            "targets": copy.deepcopy(self.targets),
            "draft": copy.deepcopy(self.draft),
            "membership": dict(self.membership),
        }

    @classmethod
    def from_dict(cls, payload: Dict[str, Any]) -> "CredentialPayload":
        if payload.get("version") != PAYLOAD_VERSION:
            raise InvalidCredentialError(
                f"unsupported credential version {payload.get('version')!r}"
            )
        try:
            return cls(
                credential_id=payload["credential_id"],
                preview_id=payload["preview_id"],
                draft_digest=payload["draft_digest"],
                reviewer=payload["reviewer"],
                note=payload.get("note"),
                issued_at=payload["issued_at"],
                expires_at=payload.get("expires_at"),
                nonce=payload["nonce"],
                catalog_revision=payload["catalog_revision"],
                targets=payload["targets"],
                draft=payload.get("draft") or {"mutations": []},
                membership=payload.get("membership") or {},
                version=payload["version"],
            )
        except (KeyError, TypeError) as exc:
            raise InvalidCredentialError(
                f"credential payload is missing a required field: {exc}"
            ) from exc

    def targets_digest(self) -> str:
        return records_digest(self.targets)


@dataclass
class Credential:
    payload: CredentialPayload
    token: str
    state: str = ACTIVE
    consumed_at: Optional[str] = None
    detail: Optional[str] = None

    @property
    def credential_id(self) -> str:
        return self.payload.credential_id

    @property
    def preview_id(self) -> str:
        return self.payload.preview_id

    @property
    def affected_instances(self) -> List[str]:
        return sorted({record["instance"] for record in self.payload.targets})

    @property
    def affected_keys(self) -> List[str]:
        return sorted({record["key"] for record in self.payload.targets})

    def approved_deltas(self) -> List[InstanceDelta]:
        return deltas_from_records(self.payload.targets)

    def rebuild_draft(self) -> "Draft":
        from .draft import Draft

        return Draft.from_dict(self.payload.draft)

    def require_active(self, now: datetime) -> None:
        if self.state == CONSUMED:
            raise CredentialConsumedError(
                f"credential {self.credential_id} was already used to publish"
            )
        if self.state == REJECTED:
            raise CredentialConsumedError(
                f"credential {self.credential_id} was invalidated by a rejected "
                "publish; re-review the new difference"
            )
        if self.state == EXPIRED:
            raise CredentialStateError(
                f"credential {self.credential_id} has expired"
            )
        if self.state != ACTIVE:
            raise CredentialStateError(
                f"credential {self.credential_id} is not active ({self.state})"
            )
        expires_at = self.payload.expires_at
        if expires_at is not None:
            deadline = datetime.fromisoformat(expires_at.replace("Z", "+00:00"))
            if now >= deadline:
                self.state = EXPIRED
                raise CredentialStateError(
                    f"credential {self.credential_id} expired at {expires_at}"
                )

    def to_dict(self) -> Dict[str, Any]:
        return {
            "credential_id": self.credential_id,
            "preview_id": self.preview_id,
            "state": self.state,
            "reviewer": self.payload.reviewer,
            "note": self.payload.note,
            "issued_at": self.payload.issued_at,
            "expires_at": self.payload.expires_at,
            "catalog_revision": self.payload.catalog_revision,
            "draft_digest": self.payload.draft_digest,
            "targets": copy.deepcopy(self.payload.targets),
            "consumed_at": self.consumed_at,
            "detail": self.detail,
            "token": self.token,
        }


def build_credential(
    *,
    secret: bytes,
    preview_id: str,
    draft_digest: str,
    draft: "Draft",
    deltas: Sequence[InstanceDelta],
    membership: Mapping[str, Optional[str]],
    reviewer: str,
    note: Optional[str],
    now: datetime,
    ttl_seconds: Optional[float],
    catalog_revision: int,
) -> Credential:
    issued = now.astimezone(timezone.utc)
    expires = None
    if ttl_seconds is not None:
        expires = format_timestamp(issued + timedelta(seconds=ttl_seconds))
    payload = CredentialPayload(
        credential_id=uuid.uuid4().hex,
        preview_id=preview_id,
        draft_digest=draft_digest,
        reviewer=reviewer,
        note=note,
        issued_at=format_timestamp(issued),
        expires_at=expires,
        nonce=secrets.token_hex(16),
        catalog_revision=catalog_revision,
        targets=target_records(deltas),
        draft=draft.to_dict(),
        membership={key: membership[key] for key in sorted(membership)},
    )
    token = encode_token(payload.to_dict(), secret)
    return Credential(payload=payload, token=token, state=ACTIVE)
