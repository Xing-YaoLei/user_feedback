"""Discovery catalog and its immutable revisions.

A *revision* is one immutable snapshot of the discovery catalog.  Every
resolution run pins a single revision for its whole lifetime, so endpoint
changes published while a resolution is in progress cannot be seen by that
resolution — the same catalog revision is used from start to finish.
"""

from __future__ import annotations

from dataclasses import dataclass, field, replace
from datetime import datetime
from types import MappingProxyType
from typing import Mapping

from .clock import Clock, SystemClock
from .errors import CatalogEmptyError, CatalogError
from .versions import Version, VersionRange


@dataclass(frozen=True)
class Endpoint:
    """A callable endpoint exposed by a service version."""

    address: str
    weight: int = 1
    metadata: Mapping[str, str] = field(default_factory=dict)

    def __post_init__(self) -> None:
        if not isinstance(self.address, str) or not self.address.strip():
            raise CatalogError("endpoint address must be a non-empty string")
        if self.weight < 0:
            raise CatalogError(f"endpoint weight must be non-negative, got {self.weight}")
        # Freeze the mutable mapping passed in by the caller.
        object.__setattr__(self, "metadata", MappingProxyType(dict(self.metadata)))


@dataclass(frozen=True)
class Dependency:
    """A dependency of one service version on another service."""

    service: str
    range: VersionRange

    def __post_init__(self) -> None:
        if not isinstance(self.service, str) or not self.service.strip():
            raise CatalogError("dependency service must be a non-empty string")
        object.__setattr__(self, "range", VersionRange.parse(self.range))

    @classmethod
    def of(cls, service: str, spec: str | VersionRange) -> "Dependency":
        return cls(service, VersionRange.parse(spec))


@dataclass(frozen=True)
class ServiceVersion:
    """One published version of a logical service."""

    service: str
    version: Version
    endpoints: tuple[Endpoint, ...]
    dependencies: tuple[Dependency, ...] = ()

    def __post_init__(self) -> None:
        if not isinstance(self.service, str) or not self.service.strip():
            raise CatalogError("service name must be a non-empty string")
        object.__setattr__(self, "version", Version.parse(self.version) if isinstance(self.version, str) else self.version)
        raw_endpoints = (
            self.endpoints
            if isinstance(self.endpoints, (tuple, list))
            else (self.endpoints,)
        )
        endpoints = tuple(
            endpoint if isinstance(endpoint, Endpoint) else Endpoint(endpoint)
            for endpoint in raw_endpoints
        )
        if not endpoints:
            raise CatalogError(
                f"service {self.service!r} version {self.version} must declare at least one endpoint"
            )
        object.__setattr__(self, "endpoints", endpoints)
        object.__setattr__(
            self,
            "dependencies",
            tuple(self.dependencies if isinstance(self.dependencies, (tuple, list)) else (self.dependencies,)),
        )


@dataclass(frozen=True)
class CatalogRevision:
    """Immutable snapshot: ``services[service][version] -> ServiceVersion``."""

    revision_id: int
    published_at: datetime
    services: Mapping[str, Mapping[Version, ServiceVersion]]

    @classmethod
    def build(
        cls,
        service_versions: list[ServiceVersion],
        revision_id: int,
        published_at: datetime,
    ) -> "CatalogRevision":
        if revision_id < 1:
            raise CatalogError("revision_id must be a positive integer")
        if published_at.tzinfo is None:
            raise CatalogError("published_at must be timezone-aware")
        services: dict[str, dict[Version, ServiceVersion]] = {}
        for sv in service_versions:
            bucket = services.setdefault(sv.service, {})
            if sv.version in bucket:
                raise CatalogError(
                    f"duplicate version {sv.version} for service {sv.service!r} in revision {revision_id}"
                )
            bucket[sv.version] = sv
        frozen = MappingProxyType(
            {
                name: MappingProxyType(dict(sorted(versions.items())))
                for name, versions in services.items()
            }
        )
        return cls(revision_id, published_at, frozen)

    def has_service(self, service: str) -> bool:
        return service in self.services

    def versions(self, service: str) -> tuple[Version, ...]:
        return tuple(self.services[service].keys()) if service in self.services else ()

    def lookup(self, service: str, version: Version) -> ServiceVersion | None:
        bucket = self.services.get(service)
        return bucket.get(version) if bucket is not None else None

    def latest(self, service: str) -> Version | None:
        versions = self.versions(service)
        return versions[-1] if versions else None


class DiscoveryCatalog:
    """Append-only catalog; each publish creates a new immutable revision.

    Publishing replaces the whole service set (the catalog describes the
    currently published world), while previous revisions stay available for
    in-flight resolutions and inspection.
    """

    def __init__(self, clock: Clock | None = None) -> None:
        self._clock = clock or SystemClock()
        self._revisions: list[CatalogRevision] = []

    @property
    def clock(self) -> Clock:
        return self._clock

    def publish(self, service_versions: list[ServiceVersion]) -> CatalogRevision:
        revision_id = len(self._revisions) + 1
        revision = CatalogRevision.build(list(service_versions), revision_id, self._clock.now())
        self._revisions.append(revision)
        return revision

    def publish_changes(
        self,
        *,
        upsert: list[ServiceVersion] | None = None,
        remove: list[tuple[str, str]] | None = None,
    ) -> CatalogRevision:
        """Publish a revision derived from the current one.

        ``upsert`` replaces matching service versions (or adds new ones);
        ``remove`` lists ``(service, version)`` pairs to drop.  This models
        endpoint changes during a rolling deployment.
        """
        if not self._revisions:
            raise CatalogEmptyError("cannot publish changes before an initial revision exists")
        previous = self._revisions[-1]
        merged: dict[str, dict[Version, ServiceVersion]] = {
            name: dict(versions) for name, versions in previous.services.items()
        }
        for sv in upsert or ():
            merged.setdefault(sv.service, {})[sv.version] = sv
        for service, version_text in remove or ():
            version = Version.parse(version_text)
            bucket = merged.get(service)
            if bucket is None or version not in bucket:
                raise CatalogError(
                    f"cannot remove {service}=={version}: not present in revision {previous.revision_id}"
                )
            del bucket[version]
            if not bucket:
                del merged[service]
        flattened = [sv for bucket in merged.values() for sv in bucket.values()]
        return self.publish(flattened)

    @property
    def current(self) -> CatalogRevision:
        if not self._revisions:
            raise CatalogEmptyError("catalog has no revisions yet")
        return self._revisions[-1]

    @property
    def latest_revision_id(self) -> int:
        return self.current.revision_id

    def revision(self, revision_id: int) -> CatalogRevision:
        for revision in self._revisions:
            if revision.revision_id == revision_id:
                return revision
        raise CatalogError(f"unknown revision id: {revision_id}")

    @property
    def history(self) -> tuple[CatalogRevision, ...]:
        return tuple(self._revisions)

    @staticmethod
    def with_endpoint_change(
        revision: CatalogRevision,
        *,
        revision_id: int,
        published_at: datetime,
        service: str,
        version: Version,
        new_endpoints: tuple[Endpoint, ...],
    ) -> CatalogRevision:
        """Return a copy of *revision* with one service version's endpoints replaced."""
        original = revision.lookup(service, version)
        if original is None:
            raise CatalogError(f"{service}=={version} not found in revision {revision.revision_id}")
        changed = replace(original, endpoints=tuple(new_endpoints))
        all_versions = [
            sv
            for name, bucket in revision.services.items()
            for ver, sv in bucket.items()
            if not (name == service and ver == version)
        ]
        all_versions.append(changed)
        return CatalogRevision.build(all_versions, revision_id, published_at)
