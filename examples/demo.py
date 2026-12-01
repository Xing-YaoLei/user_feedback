#!/usr/bin/env python3
"""Runnable end-to-end demonstration of the catalog resolver.

Run from the workspace root:

    python3 -B -m examples.demo

It walks through three scenarios:
  1. a successful resolution where a shared dependency is selected once;
  2. backtracking when the locally highest root version causes a conflict;
  3. an unsatisfiable case and the dependency-path conflict report.
"""

from __future__ import annotations

from datetime import datetime, timezone

from catalog_resolver import (
    CatalogResolver,
    CatalogRevision,
    Dependency,
    Endpoint,
    ManualClock,
    ResolutionRequest,
    ServiceVersion,
    StaticReachability,
    Version,
    VersionRange,
)

CLOCK = ManualClock(datetime(2026, 12, 2, 9, 0, 0, tzinfo=timezone.utc))


def sv(service: str, version: str, endpoints: list[str], deps: list[tuple[str, str]] | None = None) -> ServiceVersion:
    return ServiceVersion(
        service=service,
        version=Version.parse(version),
        endpoints=tuple(Endpoint(address) for address in endpoints),
        dependencies=tuple(
            Dependency(dep_service, VersionRange.parse(dep_range))
            for dep_service, dep_range in (deps or [])
        ),
    )


def print_header(title: str) -> None:
    print("\n" + "=" * 72)
    print(title)
    print("=" * 72)


def main() -> None:
    revision = CatalogRevision.build(
        [
            # gateway 2.0.0 prefers auth 2.0.0; gateway 1.0.0 keeps auth <2.0.0
            sv("gateway", "1.0.0", ["http://gateway/1"], [("auth", ">=1.0.0,<2.0.0"), ("billing", "*")]),
            sv("gateway", "2.0.0", ["http://gateway/2"], [("auth", "==2.0.0"), ("billing", "*")]),
            sv("auth", "1.0.0", ["http://auth/1"]),
            sv("auth", "2.0.0", ["http://auth/2"]),
            sv("billing", "1.0.0", ["http://billing/1"], [("auth", ">=1.0.0,<2.0.0")]),
        ],
        revision_id=1,
        published_at=CLOCK.now(),
    )
    resolver = CatalogResolver(probe=StaticReachability.all_reachable())
    request = ResolutionRequest.create("gateway", {"gateway": "*"})

    print_header("1. 贪心高版本触发共享依赖冲突后回溯")
    result = resolver.resolve(request, revision=revision)
    print(result.explain())
    assert result.satisfiable
    assert result.selected_versions == {"gateway": "1.0.0", "billing": "1.0.0", "auth": "1.0.0"}

    print_header("2. 允许版本把根服务限制为 2.0.0，但依赖无法共存")
    request_2 = ResolutionRequest.create(
        "gateway",
        {"gateway": "==2.0.0", "auth": ">=1.0.0,<2.0.0"},
    )
    result_2 = resolver.resolve(request_2, revision=revision)
    print(result_2.explain())
    assert not result_2.satisfiable

    print_header("3. 可达性适配器：auth 2.0.0 端点全部下线后自动降级")
    probe = StaticReachability(frozenset({("auth", "2.0.0")}))
    result_3 = resolver.resolve(
        ResolutionRequest.create("gateway", {"gateway": "*"}),
        revision=revision,
        probe=probe,
    )
    print(result_3.explain())
    assert result_3.selected_versions["auth"] == "1.0.0"

    print("\n演示完成。")


if __name__ == "__main__":
    main()
