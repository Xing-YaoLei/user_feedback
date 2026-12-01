"""Catalog resolution: pick coexisting service versions from one revision."""

from __future__ import annotations

from .catalog import (
    CatalogRevision,
    Dependency,
    DiscoveryCatalog,
    Endpoint,
    ServiceVersion,
)
from .clock import Clock, ManualClock, SystemClock
from .errors import (
    CatalogEmptyError,
    CatalogError,
    ResolutionError,
    UnsatisfiableResolutionError,
    VersionError,
)
from .reachability import (
    ReachabilityProbe,
    ScriptedReachability,
    StaticReachability,
)
from .resolver import (
    AllowedSpec,
    CandidateRejection,
    CatalogResolver,
    ConflictRequirement,
    ResolutionRequest,
    ResolutionResult,
    SelectedService,
    ServiceConflict,
)
from .versions import Constraint, Version, VersionRange

__all__ = [
    # catalog
    "CatalogRevision",
    "Dependency",
    "DiscoveryCatalog",
    "Endpoint",
    "ServiceVersion",
    # clock
    "Clock",
    "ManualClock",
    "SystemClock",
    # errors
    "CatalogEmptyError",
    "CatalogError",
    "ResolutionError",
    "UnsatisfiableResolutionError",
    "VersionError",
    # reachability
    "ReachabilityProbe",
    "ScriptedReachability",
    "StaticReachability",
    # resolver
    "AllowedSpec",
    "CandidateRejection",
    "CatalogResolver",
    "ConflictRequirement",
    "ResolutionRequest",
    "ResolutionResult",
    "SelectedService",
    "ServiceConflict",
    # versions
    "Constraint",
    "Version",
    "VersionRange",
]
