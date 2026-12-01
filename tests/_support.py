"""Shared helpers for the test suite (kept out of the importable package)."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from catalog_resolver import (
    CatalogRevision,
    Dependency,
    Endpoint,
    ServiceVersion,
    Version,
    VersionRange,
)

BASE_TIME = datetime(2026, 12, 2, 9, 0, 0, tzinfo=timezone.utc)


def make_revision(spec: dict[str, dict[str, list]], revision_id: int = 1) -> CatalogRevision:
    """Build a revision from compact data.

    spec[service][version] = [endpoint, endpoint, ..., ("dep", "range"), ...]

    Strings are treated as endpoint addresses; tuples/pairs are dependencies.
    """
    service_versions: list[ServiceVersion] = []
    for service, versions in spec.items():
        for version_text, entries in versions.items():
            endpoints: list[Endpoint] = []
            dependencies: list[Dependency] = []
            for entry in entries:
                if isinstance(entry, str):
                    endpoints.append(Endpoint(entry))
                else:
                    dep_service, dep_range = entry
                    dependencies.append(Dependency(dep_service, VersionRange.parse(dep_range)))
            if not endpoints:
                endpoints.append(Endpoint(f"{service}/{version_text}/http"))
            service_versions.append(
                ServiceVersion(
                    service=service,
                    version=Version.parse(version_text),
                    endpoints=tuple(endpoints),
                    dependencies=tuple(dependencies),
                )
            )
    return CatalogRevision.build(service_versions, revision_id, BASE_TIME + timedelta(minutes=revision_id))


def request(root: str, allowed: dict):
    from catalog_resolver import ResolutionRequest

    return ResolutionRequest.create(root, allowed)
