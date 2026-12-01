"""Configuration center with review-bound preview and publish entry points.

Public API
----------
``ConfigCenter``
    Build a catalog with global / group / instance layers, register instances,
    preview a draft, approve it and publish it.

``Draft``
    Absolute set / delete / instance mutations that can be previewed.

``LiveConfig``
    The read path used by running instances.

See ``README.md`` for a worked example and the exact review semantics.
"""

from __future__ import annotations

from .catalog import (
    GLOBAL_SCOPE,
    GROUP_SCOPE,
    INSTANCE_SCOPE,
    PRECEDENCE,
    CatalogSnapshot,
)
from .center import (
    PUBLISHED,
    REJECTED_RESULT,
    ConfigCenter,
    LiveConfig,
    PublishResult,
    describe_result,
)
from .clock import ManualClock, default_clock
from .credentials import Credential
from .diff import InstanceDelta, LayerChange, ReviewReport
from .draft import (
    AddInstance,
    DeleteKey,
    Draft,
    MoveInstance,
    SetKey,
    merge,
)
from .errors import (
    ConfigCenterError,
    CredentialConsumedError,
    CredentialStateError,
    InstanceExistsError,
    InstanceNotFoundError,
    InvalidCredentialError,
    InvalidMutationError,
    InvalidValueError,
    PreviewNotFoundError,
    PreviewStateError,
    ValidationError,
)
from .preview import Preview
from .storage import JsonStateStore
from .values import DELETE, canonical_value

__all__ = [
    "ConfigCenter",
    "Draft",
    "LiveConfig",
    "PublishResult",
    "Preview",
    "Credential",
    "JsonStateStore",
    "InstanceDelta",
    "LayerChange",
    "ReviewReport",
    "CatalogSnapshot",
    "ManualClock",
    "default_clock",
    "describe_result",
    "SetKey",
    "DeleteKey",
    "AddInstance",
    "MoveInstance",
    "merge",
    "DELETE",
    "canonical_value",
    "GLOBAL_SCOPE",
    "GROUP_SCOPE",
    "INSTANCE_SCOPE",
    "PRECEDENCE",
    "PUBLISHED",
    "REJECTED_RESULT",
    "ConfigCenterError",
    "ValidationError",
    "InvalidValueError",
    "InvalidMutationError",
    "InstanceNotFoundError",
    "InstanceExistsError",
    "PreviewNotFoundError",
    "PreviewStateError",
    "InvalidCredentialError",
    "CredentialStateError",
    "CredentialConsumedError",
]
