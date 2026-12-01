"""Exception types used across the catalog resolver package."""

from __future__ import annotations


class VersionError(ValueError):
    """Raised when a version string or version range cannot be parsed."""


class CatalogError(ValueError):
    """Raised when a catalog revision is built from invalid data."""


class CatalogEmptyError(CatalogError):
    """Raised when a catalog is queried before any revision was published."""


class ResolutionError(ValueError):
    """Raised for invalid resolution requests."""


class UnsatisfiableResolutionError(ResolutionError):
    """Raised by ``raise_if_unsatisfied`` when no feasible combination exists.

    The full structured conflict report is available on :attr:`result`.
    """

    def __init__(self, result: "ResolutionResult") -> None:  # type: ignore[name-defined]
        super().__init__(result.explain())
        self.result = result
