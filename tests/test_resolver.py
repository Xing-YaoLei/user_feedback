import unittest
from datetime import timedelta

from catalog_resolver import (
    CatalogResolver,
    DiscoveryCatalog,
    ManualClock,
    ResolutionError,
    ResolutionRequest,
    StaticReachability,
    UnsatisfiableResolutionError,
    Version,
)

from _support import BASE_TIME, make_revision, request


class HappyPathTests(unittest.TestCase):
    def test_shared_dependency_resolved_once_high_version_preferred(self) -> None:
        revision = make_revision(
            {
                "gateway": {
                    "1.0.0": ["http://gw/1", ("auth", ">=1.0.0"), ("billing", ">=1.0.0")]
                },
                "auth": {"1.0.0": ["http://auth/1"], "2.0.0": ["http://auth/2"]},
                "billing": {"1.0.0": ["http://bill/1", ("auth", ">=1.0.0,<2.0.0")]},
            }
        )
        resolver = CatalogResolver()
        result = resolver.resolve(request("gateway", {"gateway": "*"}), revision=revision)

        self.assertTrue(result.satisfiable)
        # One shared version per logical service.
        self.assertEqual(set(result.selection), {"gateway", "auth", "billing"})
        self.assertEqual(
            result.selected_versions,
            {"gateway": "1.0.0", "billing": "1.0.0", "auth": "1.0.0"},
        )
        # auth 1.0.0 is the only version satisfying billing's <2.0.0 range,
        # even though 2.0.0 exists and is higher.
        self.assertEqual(str(result.selection["auth"].version), "1.0.0")
        self.assertEqual(
            result.selection["auth"].required_by, ("gateway", "billing")
        )
        self.assertEqual(
            [ep.address for ep in result.selection["auth"].endpoints],
            ["http://auth/1"],
        )

    def test_resolvable_diamond_keeps_highest_shared(self) -> None:
        revision = make_revision(
            {
                "root": {
                    "1.0.0": ["http://root", ("a", "*"), ("b", "*")]
                },
                "a": {"1.0.0": ["http://a", ("lib", ">=1.0.0,<2.0.0")]},
                "b": {"1.0.0": ["http://b", ("lib", ">=1.0.0")]},
                "lib": {
                    "1.0.0": ["http://lib/1"],
                    "1.5.0": ["http://lib/15"],
                    "2.0.0": ["http://lib/2"],
                },
            }
        )
        result = CatalogResolver().resolve(
            request("root", {"root": "*"}), revision=revision
        )
        self.assertTrue(result.satisfiable)
        self.assertEqual(result.selected_versions["lib"], "1.5.0")
        self.assertEqual(set(result.selection["lib"].required_by), {"a", "b"})

    def test_cycles_are_supported(self) -> None:
        revision = make_revision(
            {
                "a": {"1.0.0": ["http://a", ("b", "==1.0.0")]},
                "b": {"1.0.0": ["http://b", ("a", "==1.0.0")]},
            }
        )
        result = CatalogResolver().resolve(
            request("a", {"a": "*"}), revision=revision
        )
        self.assertTrue(result.satisfiable)
        self.assertEqual(result.selected_versions, {"a": "1.0.0", "b": "1.0.0"})

    def test_explain_success_lists_endpoints(self) -> None:
        revision = make_revision({"api": {"1.0.0": ["http://api"]}})
        result = CatalogResolver().resolve(
            request("api", {"api": "==1.0.0"}), revision=revision
        )
        text = result.explain()
        self.assertIn("解析成功", text)
        self.assertIn("api==1.0.0", text)
        self.assertIn("http://api", text)


class BacktrackingTests(unittest.TestCase):
    def test_locally_optimal_pick_backtracks_to_feasible_combo(self) -> None:
        # gateway 2.0.0 (highest) forces auth 2.0.0, which billing 1.0.0
        # forbids; the resolver must backtrack to gateway 1.0.0 + auth 1.0.0.
        revision = make_revision(
            {
                "gateway": {
                    "1.0.0": ["http://gw/1", ("auth", ">=1.0.0,<2.0.0"), ("billing", "*")],
                    "2.0.0": ["http://gw/2", ("auth", "==2.0.0"), ("billing", "*")],
                },
                "auth": {"1.0.0": ["http://auth/1"], "2.0.0": ["http://auth/2"]},
                "billing": {"1.0.0": ["http://bill", ("auth", ">=1.0.0,<2.0.0")]},
            }
        )
        result = CatalogResolver().resolve(
            request("gateway", {"gateway": "*"}), revision=revision
        )
        self.assertTrue(result.satisfiable, result.explain())
        self.assertEqual(
            result.selected_versions,
            {"gateway": "1.0.0", "billing": "1.0.0", "auth": "1.0.0"},
        )

    def test_unreachable_candidates_are_skipped_with_backtracking(self) -> None:
        revision = make_revision(
            {
                "gateway": {
                    "1.0.0": ["http://gw/1", ("auth", "*")],
                    "2.0.0": ["http://gw/2", ("auth", "*")],
                },
                "auth": {"1.0.0": ["http://auth/1"], "2.0.0": ["http://auth/2"]},
            }
        )
        # gateway 2.0.0 has no reachable endpoint; fall back to 1.0.0.
        probe = StaticReachability(frozenset({("gateway", "2.0.0")}))
        result = CatalogResolver().resolve(
            request("gateway", {"gateway": "*"}), revision=revision, probe=probe
        )
        self.assertTrue(result.satisfiable)
        self.assertEqual(result.selected_versions["gateway"], "1.0.0")

    def test_unreachable_dependency_falls_back_to_older_version(self) -> None:
        revision = make_revision(
            {
                "gateway": {
                    "1.0.0": ["http://gw/1", ("auth", "==1.0.0")],
                    "2.0.0": ["http://gw/2", ("auth", "==2.0.0")],
                },
                "auth": {"1.0.0": ["http://auth/1"], "2.0.0": ["http://auth/2"]},
            }
        )
        probe = StaticReachability(frozenset({("auth", "2.0.0")}))
        result = CatalogResolver().resolve(
            request("gateway", {"gateway": "*"}), revision=revision, probe=probe
        )
        self.assertTrue(result.satisfiable)
        self.assertEqual(result.selected_versions["gateway"], "1.0.0")
        self.assertEqual(result.selected_versions["auth"], "1.0.0")


class ConflictReportTests(unittest.TestCase):
    def test_unsatisfiable_diamond_reports_paths_ranges_and_rejections(self) -> None:
        revision = make_revision(
            {
                "root": {"1.0.0": ["http://root", ("a", "*"), ("b", "*")]},
                "a": {"1.0.0": ["http://a", ("x", "==1.0.0")]},
                "b": {"1.0.0": ["http://b", ("x", "==2.0.0")]},
                "x": {"1.0.0": ["http://x/1"], "2.0.0": ["http://x/2"]},
            }
        )
        result = CatalogResolver().resolve(
            request("root", {"root": "*"}), revision=revision
        )
        self.assertFalse(result.satisfiable)
        self.assertEqual(len(result.conflicts), 1)
        conflict = result.conflicts[0]
        self.assertEqual(conflict.service, "x")

        # Both dependency paths and both ranges must be reported.
        paths = {row.path_text: row.range for row in conflict.requirements}
        self.assertEqual(paths.get("root -> a -> x"), "==1.0.0")
        self.assertEqual(paths.get("root -> b -> x"), "==2.0.0")
        for row in conflict.requirements:
            self.assertFalse(row.is_root)
            self.assertIn(row.requirer, ("a", "b"))

        # Every catalog candidate carries the range that rejected it.
        versions = {str(rejection.version) for rejection in conflict.candidate_rejections}
        self.assertEqual(versions, {"1.0.0", "2.0.0"})
        by_version = {
            str(rejection.version): rejection for rejection in conflict.candidate_rejections
        }
        self.assertEqual(by_version["1.0.0"].range_failures, ("==2.0.0",))
        self.assertEqual(by_version["2.0.0"].range_failures, ("==1.0.0",))
        self.assertFalse(any(r.unreachable for r in conflict.candidate_rejections))

        text = result.explain()
        self.assertIn("解析失败", text)
        self.assertIn("root -> a -> x", text)
        self.assertIn("root -> b -> x", text)
        self.assertIn("==1.0.0", text)
        self.assertIn("==2.0.0", text)

    def test_all_candidates_unreachable_reports_unreachable_reason(self) -> None:
        revision = make_revision(
            {"api": {"1.0.0": ["http://api/1"], "2.0.0": ["http://api/2"]}}
        )
        probe = StaticReachability(frozenset({"api"}))
        result = CatalogResolver().resolve(
            request("api", {"api": "*"}), revision=revision, probe=probe
        )
        self.assertFalse(result.satisfiable)
        conflict = result.conflicts[0]
        self.assertTrue(all(r.unreachable for r in conflict.candidate_rejections))
        self.assertIn("无可达端点", result.explain())

    def test_missing_service_is_reported_with_path(self) -> None:
        revision = make_revision(
            {"gateway": {"1.0.0": ["http://gw", ("ghost", "*")]}}
        )
        result = CatalogResolver().resolve(
            request("gateway", {"gateway": "*"}), revision=revision
        )
        self.assertFalse(result.satisfiable)
        conflict = result.conflicts[0]
        self.assertEqual(conflict.service, "ghost")
        self.assertEqual(conflict.requirements[0].path, ("gateway", "ghost"))
        self.assertIsNone(conflict.candidate_rejections[0].version)
        self.assertIn("目录中不存在", result.explain())

    def test_allowed_versions_blocking_is_reported(self) -> None:
        revision = make_revision({"api": {"1.0.0": ["http://api/1"]}})
        result = CatalogResolver().resolve(
            request("api", {"api": "==2.0.0"}), revision=revision
        )
        self.assertFalse(result.satisfiable)
        rejection = result.conflicts[0].candidate_rejections[0]
        self.assertTrue(rejection.allowed_blocked)
        self.assertEqual(rejection.range_failures, ("==2.0.0",))
        self.assertIn("不在允许版本内", result.explain())

    def test_raise_if_unsatisfied(self) -> None:
        revision = make_revision({"api": {"1.0.0": ["http://api"]}})
        ok = CatalogResolver().resolve(request("api", {"api": "*"}), revision=revision)
        self.assertIs(ok.raise_if_unsatisfied(), ok)

        bad = CatalogResolver().resolve(request("api", {"api": "==9.9.9"}), revision=revision)
        with self.assertRaises(UnsatisfiableResolutionError) as ctx:
            bad.raise_if_unsatisfied()
        self.assertIs(ctx.exception.result, bad)


class AllowedVersionsTests(unittest.TestCase):
    def setUp(self) -> None:
        self.revision = make_revision(
            {
                "api": {
                    "1.0.0": ["http://api/1", ("lib", "==1.0.0")],
                    "2.0.0": ["http://api/2", ("lib", "==2.0.0")],
                },
                "lib": {"1.0.0": ["http://lib/1"], "2.0.0": ["http://lib/2"]},
            }
        )

    def test_range_restriction_pins_lower_root(self) -> None:
        result = CatalogResolver().resolve(
            request("api", {"api": ">=1.0.0,<2.0.0"}), revision=self.revision
        )
        self.assertTrue(result.satisfiable)
        self.assertEqual(result.selected_versions["api"], "1.0.0")
        self.assertEqual(result.selected_versions["lib"], "1.0.0")

    def test_explicit_version_set_restriction(self) -> None:
        req = ResolutionRequest.create("api", {"api": ["1.0.0"]})
        result = CatalogResolver().resolve(req, revision=self.revision)
        self.assertTrue(result.satisfiable)
        self.assertEqual(result.selected_versions["api"], "1.0.0")

    def test_dependency_level_allowed_versions(self) -> None:
        result = CatalogResolver().resolve(
            request("api", {"api": "*", "lib": "==1.0.0"}), revision=self.revision
        )
        self.assertTrue(result.satisfiable)
        # api 2.0.0 requires lib 2.0.0, blocked by the lib allow-list, so it backtracks.
        self.assertEqual(result.selected_versions["api"], "1.0.0")
        self.assertEqual(result.selected_versions["lib"], "1.0.0")

    def test_root_must_be_in_allowed_versions(self) -> None:
        with self.assertRaises(ResolutionError):
            ResolutionRequest.create("api", {"other": "*"})
        with self.assertRaises(ResolutionError):
            ResolutionRequest.create("api", None)


class RevisionPinningTests(unittest.TestCase):
    def _catalog(self) -> tuple[DiscoveryCatalog, ManualClock]:
        clock = ManualClock(BASE_TIME)
        catalog = DiscoveryCatalog(clock)
        catalog.publish(
            [
                sv("api", "1.0.0", ("http://api/1",)),
                sv("api", "2.0.0", ("http://api/2",)),
            ]
        )
        return catalog, clock

    def test_resolution_pins_revision_even_when_catalog_changes(self) -> None:
        from catalog_resolver import Endpoint, ServiceVersion

        catalog, clock = self._catalog()
        resolver = CatalogResolver(catalog)
        first_result = resolver.resolve(
            request("api", {"api": "*"})
        )
        self.assertEqual(first_result.revision_id, 1)
        self.assertEqual(first_result.selected_versions["api"], "2.0.0")

        # A deployment publishes a new revision (2.0.0 endpoint gone).
        clock.advance(seconds=30)
        catalog.publish_changes(remove=[("api", "2.0.0")])
        self.assertEqual(catalog.latest_revision_id, 2)

        # Re-resolution uses revision 2 and must adapt.
        second_result = resolver.resolve(request("api", {"api": "*"}))
        self.assertEqual(second_result.revision_id, 2)
        self.assertEqual(second_result.selected_versions["api"], "1.0.0")

        # The earlier pinned result is untouched and still describes revision 1.
        self.assertEqual(first_result.revision_id, 1)
        self.assertEqual(
            [ep.address for ep in first_result.selection["api"].endpoints],
            ["http://api/2"],
        )

    def test_in_flight_resolution_uses_single_revision_with_scripted_publish(self) -> None:
        from catalog_resolver import ScriptedReachability

        catalog, _clock = self._catalog()
        resolver = CatalogResolver(catalog)
        published = {"done": False}

        def probe(service, version, endpoints):
            # Simulate a publish landing *during* the resolution (once only).
            if not published["done"]:
                published["done"] = True
                catalog.publish_changes(remove=[("api", "2.0.0")])
            return endpoints

        result = resolver.resolve(
            request("api", {"api": "*"}), probe=ScriptedReachability(probe)
        )
        # The run pinned revision 1 before the probe ran, so the in-flight
        # resolution still sees 2.0.0 and reports revision 1.
        self.assertEqual(result.revision_id, 1)
        self.assertTrue(result.satisfiable)
        self.assertEqual(result.selected_versions["api"], "2.0.0")


class DeterminismTests(unittest.TestCase):
    def test_repeated_runs_return_identical_selection(self) -> None:
        revision = make_revision(
            {
                "root": {"1.0.0": ["http://root", ("a", "*"), ("b", "*")]},
                "a": {
                    "1.0.0": ["http://a/1", ("lib", ">=1.0.0,<2.0.0")],
                    "2.0.0": ["http://a/2", ("lib", "==2.0.0")],
                },
                "b": {"1.0.0": ["http://b", ("lib", ">=1.0.0,<2.0.0")]},
                "lib": {
                    "1.0.0": ["http://lib/1"],
                    "1.5.0": ["http://lib/15"],
                    "2.0.0": ["http://lib/2"],
                },
            }
        )
        resolver = CatalogResolver()
        first = resolver.resolve(request("root", {"root": "*"}), revision=revision)
        for _ in range(5):
            again = resolver.resolve(request("root", {"root": "*"}), revision=revision)
            self.assertEqual(again.selected_versions, first.selected_versions)
        self.assertEqual(first.selected_versions["lib"], "1.5.0")

    def test_explicit_revision_overrides_catalog(self) -> None:
        catalog, _clock = RevisionPinningTests._catalog(self)
        old = catalog.revision(1)
        catalog.publish_changes(remove=[("api", "2.0.0")])
        resolver = CatalogResolver(catalog)
        result = resolver.resolve(request("api", {"api": "*"}), revision=old)
        self.assertEqual(result.revision_id, 1)
        self.assertEqual(result.selected_versions["api"], "2.0.0")

    def test_resolver_without_revision_raises(self) -> None:
        with self.assertRaises(ResolutionError):
            CatalogResolver().resolve(request("api", {"api": "*"}))


def sv(service, version, endpoints, dependencies=()):
    from catalog_resolver import ServiceVersion

    return ServiceVersion(
        service=service,
        version=Version.parse(version),
        endpoints=tuple(endpoints),
        dependencies=tuple(dependencies),
    )


if __name__ == "__main__":
    unittest.main()
