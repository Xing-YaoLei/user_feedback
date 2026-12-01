"""Dependency resolution over a single pinned catalog revision.

Selection rules (from the service-discovery requirements):

* one logical service gets exactly one selected version for the whole
  resolution, so every caller in the group shares it;
* only versions with at least one reachable endpoint are eligible;
* higher versions are tried first (greedy preference);
* when a locally optimal pick makes a shared dependency impossible, the
  resolver backtracks and tries the next feasible combination within the same
  catalog snapshot;
* if no combination exists, the result carries dependency paths and the
  version ranges that conflicted, plus per-candidate rejection reasons.
"""

from __future__ import annotations

from dataclasses import dataclass, field, replace
from types import MappingProxyType
from typing import Mapping, Sequence

from .catalog import CatalogRevision, Dependency, DiscoveryCatalog
from .errors import ResolutionError, UnsatisfiableResolutionError
from .reachability import ReachabilityProbe, StaticReachability
from .versions import Version, VersionRange


# --------------------------------------------------------------------------- #
# Request model
# --------------------------------------------------------------------------- #


@dataclass(frozen=True)
class ServiceRef:
    name: str


@dataclass(frozen=True)
class Requirement:
    """One range constraint on a service along a dependency path."""

    service: ServiceRef
    range: VersionRange
    required_by: ServiceRef | None  # None means: requested as the root
    path: tuple[ServiceRef, ...]

    @classmethod
    def root(cls, service: str, spec: str | VersionRange) -> "Requirement":
        ref = ServiceRef(service)
        return cls(ref, VersionRange.parse(spec), None, ())

    @classmethod
    def edge(cls, dependency: Dependency, requirer: ServiceRef, path: tuple[ServiceRef, ...]) -> "Requirement":
        return cls(ServiceRef(dependency.service), dependency.range, requirer, path)

    @property
    def is_root(self) -> bool:
        return self.required_by is None

    @property
    def path_chain(self) -> tuple[ServiceRef, ...]:
        return self.path + (self.service,)

    def path_text(self) -> str:
        return " -> ".join(ref.name for ref in self.path_chain)


@dataclass(frozen=True)
class AllowedSpec:
    """The allowed-versions entry for one service.

    Either a range (parsed from a string), an explicit set of exact versions,
    both, or — when both fields are empty — no restriction.
    """

    range: VersionRange | None
    exact: frozenset[Version]

    @classmethod
    def parse(cls, value: str | VersionRange | Sequence[str | Version] | None) -> "AllowedSpec":
        if value is None:
            return cls(None, frozenset())
        if isinstance(value, str):
            parsed = VersionRange.parse(value)
            return cls(parsed if parsed.constraints else None, frozenset())
        if isinstance(value, VersionRange):
            return cls(value if value.constraints else None, frozenset())
        if isinstance(value, (list, tuple, set, frozenset)):
            exact = frozenset(
                Version.parse(item) if isinstance(item, str) else item for item in value
            )
            return cls(None, exact)
        raise ResolutionError(
            f"allowed version entry must be a range string or a sequence of versions, got {type(value).__name__}"
        )

    def allows(self, version: Version) -> bool:
        if self.exact and version not in self.exact:
            return False
        if self.range is not None and not self.range.matches(version):
            return False
        return True

    def render(self) -> str:
        parts = []
        if self.range is not None:
            parts.append(str(self.range))
        if self.exact:
            parts.append("in {" + ", ".join(str(v) for v in sorted(self.exact)) + "}")
        return " & ".join(parts) if parts else "*"


@dataclass(frozen=True)
class ResolutionRequest:
    root: str
    allowed_versions: Mapping[str, AllowedSpec]

    @classmethod
    def create(
        cls,
        root: str,
        allowed_versions: Mapping[str, str | VersionRange | Sequence[str | Version] | AllowedSpec] | None = None,
    ) -> "ResolutionRequest":
        if not isinstance(root, str) or not root.strip():
            raise ResolutionError("root service must be a non-empty string")
        raw = dict(allowed_versions or {})
        if root not in raw:
            raise ResolutionError(
                f"allowed_versions must constrain the root service {root!r}"
            )
        parsed = {
            name: value if isinstance(value, AllowedSpec) else AllowedSpec.parse(value)
            for name, value in raw.items()
        }
        return cls(root, MappingProxyType(parsed))


# --------------------------------------------------------------------------- #
# Result model
# --------------------------------------------------------------------------- #


@dataclass(frozen=True)
class SelectedService:
    service: str
    version: Version
    endpoints: tuple[Endpoint, ...]
    dependencies: tuple[Dependency, ...]
    required_by: tuple[str, ...]


@dataclass(frozen=True)
class ConflictRequirement:
    path: tuple[str, ...]
    requirer: str | None  # None for the root request
    range: str
    is_root: bool

    @property
    def path_text(self) -> str:
        return " -> ".join(self.path)


@dataclass(frozen=True)
class CandidateRejection:
    """Why one catalog version of the conflicting service could not be used."""

    version: Version | None  # None when the service itself is absent
    range_failures: tuple[str, ...]
    allowed_blocked: bool
    unreachable: bool
    note: str = ""


@dataclass(frozen=True)
class ServiceConflict:
    service: str
    requirements: tuple[ConflictRequirement, ...]
    candidate_rejections: tuple[CandidateRejection, ...]
    allowed: str | None
    note: str = ""


@dataclass(frozen=True)
class ResolutionResult:
    request: ResolutionRequest
    revision_id: int
    satisfiable: bool
    selection: Mapping[str, SelectedService] = field(default_factory=dict)
    conflicts: tuple[ServiceConflict, ...] = ()

    @property
    def selected_versions(self) -> dict[str, str]:
        return {name: str(item.version) for name, item in self.selection.items()}

    def raise_if_unsatisfied(self) -> "ResolutionResult":
        if not self.satisfiable:
            raise UnsatisfiableResolutionError(self)
        return self

    def explain(self) -> str:
        """Human-readable, deployment-oriented conflict report (Chinese)."""
        if self.satisfiable:
            lines = [
                f"解析成功：根服务 {self.request.root!r} 在目录修订 #{self.revision_id} 选定版本组合：",
            ]
            for name, item in self.selection.items():
                endpoints = ", ".join(ep.address for ep in item.endpoints)
                lines.append(f"  - {name}=={item.version}（端点：{endpoints}）")
            return "\n".join(lines)

        lines = [
            f"解析失败：根服务 {self.request.root!r} 在目录修订 #{self.revision_id} "
            "找不到可共存的版本组合。",
            "每个逻辑服务在同一次解析中只能选择一个有可达端点的共享版本。",
        ]
        for conflict in self.conflicts:
            lines.append(f"冲突服务 {conflict.service!r}：")
            if conflict.note:
                lines.append(f"  说明：{conflict.note}")
            if conflict.allowed:
                lines.append(f"  允许版本：{conflict.allowed}")
            if conflict.requirements:
                lines.append("  依赖路径与范围：")
                for requirement in conflict.requirements:
                    if requirement.is_root:
                        lines.append(f"    - 根请求 {requirement.path_text} 要求 {requirement.range}")
                    else:
                        lines.append(
                            f"    - 路径 {requirement.path_text} 要求 {requirement.range}"
                            f"（由 {requirement.requirer} 依赖）"
                        )
            if conflict.candidate_rejections:
                lines.append("  候选版本排除原因：")
                for rejection in conflict.candidate_rejections:
                    label = str(rejection.version) if rejection.version is not None else "（目录中不存在该服务）"
                    reasons = list(rejection.range_failures)
                    if rejection.allowed_blocked:
                        reasons.append("不在允许版本内")
                    if rejection.unreachable:
                        reasons.append("无可达端点")
                    if rejection.note:
                        reasons.append(rejection.note)
                    lines.append(f"    - {label}：{'；'.join(reasons) if reasons else '不可用'}")
        return "\n".join(lines)


# --------------------------------------------------------------------------- #
# Internal helpers
# --------------------------------------------------------------------------- #


class _CachedProbe:
    """Cache probe answers for the duration of one resolution run."""

    def __init__(self, probe: ReachabilityProbe) -> None:
        self._probe = probe
        self._cache: dict[tuple[str, Version], tuple[Endpoint, ...]] = {}

    def reachable_endpoints(
        self, service: str, version: Version, endpoints: tuple[Endpoint, ...]
    ) -> tuple[Endpoint, ...]:
        key = (service, version)
        if key not in self._cache:
            self._cache[key] = self._probe.reachable_endpoints(service, version, endpoints)
        return self._cache[key]


@dataclass
class _Failure:
    depth: int
    service: str
    requirements: list[Requirement]
    rejections: list[CandidateRejection]


# --------------------------------------------------------------------------- #
# Resolver
# --------------------------------------------------------------------------- #


class CatalogResolver:
    """Resolves one root service into a coexisting set of shared versions."""

    def __init__(
        self,
        catalog: DiscoveryCatalog | None = None,
        probe: ReachabilityProbe | None = None,
    ) -> None:
        self._catalog = catalog
        self._default_probe = probe or StaticReachability.all_reachable()

    def resolve(
        self,
        request: ResolutionRequest,
        *,
        revision: CatalogRevision | None = None,
        probe: ReachabilityProbe | None = None,
    ) -> ResolutionResult:
        if revision is None:
            if self._catalog is None:
                raise ResolutionError(
                    "no catalog revision supplied: pass revision=... or construct the resolver with a catalog"
                )
            # Pin one immutable revision for the entire resolution; endpoint
            # changes published afterwards are invisible to this run.
            revision = self._catalog.current
        active_probe = _CachedProbe(probe or self._default_probe)

        requirements: dict[str, list[Requirement]] = {}
        order: list[str] = []

        def add_requirement(requirement: Requirement) -> None:
            name = requirement.service.name
            is_new = name not in requirements
            requirements.setdefault(name, []).append(requirement)
            if is_new:
                order.append(name)

        root_spec = request.allowed_versions[request.root]
        add_requirement(
            Requirement.root(request.root, root_spec.range or VersionRange.any())
        )

        assignments: dict[str, Version] = {}

        def evaluate(name: str) -> tuple[list[tuple[Version, ServiceVersion, tuple[Endpoint, ...]]], list[CandidateRejection]]:
            reqs = requirements[name]
            allowed = request.allowed_versions.get(name)
            bucket = revision.services.get(name)
            if bucket is None:
                return [], [
                    CandidateRejection(
                        version=None,
                        range_failures=(),
                        allowed_blocked=False,
                        unreachable=False,
                        note=f"服务未在目录修订 #{revision.revision_id} 中发布",
                    )
                ]

            candidates: list[tuple[Version, ServiceVersion, tuple[Endpoint, ...]]] = []
            rejections: list[CandidateRejection] = []
            # Buckets are stored ascending; iterate descending to prefer high versions.
            for version in reversed(bucket):
                service_version = bucket[version]
                range_failures = tuple(
                    str(req.range) for req in reqs if not req.range.matches(version)
                )
                allowed_blocked = allowed is not None and not allowed.allows(version)
                if range_failures or allowed_blocked:
                    rejections.append(
                        CandidateRejection(version, range_failures, allowed_blocked, False)
                    )
                    continue
                reachable = active_probe.reachable_endpoints(
                    name, version, service_version.endpoints
                )
                if not reachable:
                    rejections.append(CandidateRejection(version, (), False, True))
                    continue
                candidates.append((version, service_version, reachable))
            return candidates, rejections

        def dfs(depth: int) -> _Failure | None:
            name = next((candidate for candidate in order if candidate not in assignments), None)
            if name is None:
                return None  # every discovered service is assigned: feasible combination

            candidates, rejections = evaluate(name)
            if not candidates:
                return _Failure(depth, name, list(requirements[name]), rejections)

            # Keep the deepest, most explanatory failure seen while backtracking.
            worst = _Failure(depth, name, list(requirements[name]), rejections)

            for version, service_version, _endpoints in candidates:
                assignments[name] = version
                added: list[tuple[str, Requirement]] = []
                hard_failure: _Failure | None = None

                for dependency in service_version.dependencies:
                    dep_name = dependency.service
                    path = tuple(requirements[name][0].path_chain)
                    requirement = Requirement.edge(dependency, ServiceRef(name), path)
                    add_requirement(requirement)
                    added.append((dep_name, requirement))

                    target = assignments.get(dep_name)
                    if target is not None and not dependency.range.matches(target):
                        # The shared version already chosen for this dependency
                        # cannot satisfy the new caller: record and backtrack.
                        # Re-evaluate every catalog version against the full,
                        # now-conflicting requirement set so the report lists
                        # each candidate's rejection reason.
                        _, all_rejections = evaluate(dep_name)
                        annotated = tuple(
                            replace(
                                rejection,
                                note=(
                                    f"已为该逻辑服务选定共享版本 {target}，"
                                    f"不满足 {name} 的范围 {dependency.range}"
                                ),
                            )
                            if rejection.version == target
                            else rejection
                            for rejection in all_rejections
                        )
                        hard_failure = _Failure(
                            depth + 1,
                            dep_name,
                            list(requirements[dep_name]),
                            list(annotated),
                        )
                        break

                if hard_failure is None:
                    failure = dfs(depth + 1)
                    if failure is None:
                        return None
                    if failure.depth > worst.depth:
                        worst = failure
                elif hard_failure.depth > worst.depth:
                    worst = hard_failure

                # Roll back this branch before trying the next candidate.
                del assignments[name]
                for dep_name, requirement in added:
                    requirements[dep_name].remove(requirement)
                    if not requirements[dep_name] and dep_name not in assignments:
                        order.remove(dep_name)
                        del requirements[dep_name]

            return worst

        failure = dfs(0)
        if failure is not None:
            return ResolutionResult(
                request=request,
                revision_id=revision.revision_id,
                satisfiable=False,
                conflicts=(_build_conflict(request, revision, failure),),
            )

        selection: dict[str, SelectedService] = {}
        for name in order:
            version = assignments[name]
            service_version = revision.lookup(name, version)
            assert service_version is not None
            endpoints = active_probe.reachable_endpoints(
                name, version, service_version.endpoints
            )
            requirers = tuple(
                dict.fromkeys(
                    req.required_by.name
                    for req in requirements[name]
                    if req.required_by is not None
                )
            )
            selection[name] = SelectedService(
                service=name,
                version=version,
                endpoints=endpoints,
                dependencies=service_version.dependencies,
                required_by=requirers,
            )
        return ResolutionResult(
            request=request,
            revision_id=revision.revision_id,
            satisfiable=True,
            selection=MappingProxyType(selection),
        )


def _build_conflict(
    request: ResolutionRequest,
    revision: CatalogRevision,
    failure: _Failure,
) -> ServiceConflict:
    seen: set[tuple[tuple[str, ...], str]] = set()
    rows: list[ConflictRequirement] = []
    for requirement in failure.requirements:
        chain = tuple(ref.name for ref in requirement.path_chain)
        key = (chain, str(requirement.range))
        if key in seen:
            continue
        seen.add(key)
        rows.append(
            ConflictRequirement(
                path=chain,
                requirer=None if requirement.required_by is None else requirement.required_by.name,
                range=str(requirement.range),
                is_root=requirement.is_root,
            )
        )
    # Pure "*" root rows add no information; keep them only if nothing else remains.
    informative = tuple(row for row in rows if row.range != "*")
    if informative:
        rows = list(informative)

    allowed = request.allowed_versions.get(failure.service)
    note = ""
    if revision.has_service(failure.service):
        note = "逻辑服务在同一次解析中只能选择一个共享版本"
    return ServiceConflict(
        service=failure.service,
        requirements=tuple(rows),
        candidate_rejections=tuple(failure.rejections),
        allowed=allowed.render() if allowed is not None else None,
        note=note,
    )
