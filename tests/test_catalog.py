import unittest
from datetime import datetime, timedelta, timezone

from catalog_resolver import (
    CatalogEmptyError,
    CatalogError,
    CatalogRevision,
    Dependency,
    DiscoveryCatalog,
    Endpoint,
    ManualClock,
    ServiceVersion,
    Version,
    VersionRange,
)

from _support import BASE_TIME, make_revision


def sv(service: str, version: str, endpoints=None, dependencies=()) -> ServiceVersion:
    return ServiceVersion(
        service=service,
        version=Version.parse(version),
        endpoints=tuple(endpoints or (Endpoint(f"http://{service}/{version}"),)),
        dependencies=tuple(dependencies),
    )


class RevisionTests(unittest.TestCase):
    def test_versions_sorted_ascending(self) -> None:
        revision = make_revision(
            {"api": {"2.0.0": ["http://api/2"], "1.0.0": ["http://api/1"]}}
        )
        self.assertEqual(
            [str(v) for v in revision.versions("api")], ["1.0.0", "2.0.0"]
        )
        self.assertEqual(str(revision.latest("api")), "2.0.0")
        self.assertEqual(revision.versions("missing"), ())
        self.assertIsNone(revision.latest("missing"))

    def test_service_version_requires_endpoint(self) -> None:
        with self.assertRaises(CatalogError):
            ServiceVersion(
                service="api",
                version=Version.parse("1.0.0"),
                endpoints=(),
                dependencies=(),
            )

    def test_duplicate_version_rejected(self) -> None:
        with self.assertRaises(CatalogError):
            CatalogRevision.build(
                [
                    sv("api", "1.0.0"),
                    sv("api", "1.0.0"),
                ],
                revision_id=1,
                published_at=BASE_TIME,
            )

    def test_bad_revision_metadata(self) -> None:
        with self.assertRaises(CatalogError):
            CatalogRevision.build([sv("api", "1.0.0")], 0, BASE_TIME)
        with self.assertRaises(CatalogError):
            CatalogRevision.build(
                [sv("api", "1.0.0")], 1, datetime(2026, 12, 2)  # naive datetime
            )

    def test_dependency_parses_range(self) -> None:
        dependency = Dependency("store", ">=1.0.0,<2.0.0")
        self.assertEqual(dependency.service, "store")
        self.assertIsInstance(dependency.range, VersionRange)
        self.assertTrue(dependency.range.matches(Version.parse("1.5")))


class CatalogTests(unittest.TestCase):
    def test_publish_creates_numbered_immutable_revisions(self) -> None:
        clock = ManualClock(BASE_TIME)
        catalog = DiscoveryCatalog(clock)
        with self.assertRaises(CatalogEmptyError):
            _ = catalog.current

        first = catalog.publish([sv("api", "1.0.0")])
        self.assertEqual(first.revision_id, 1)
        self.assertEqual(first.published_at, BASE_TIME)

        clock.advance(seconds=30)
        second = catalog.publish([sv("api", "1.0.0"), sv("api", "2.0.0")])
        self.assertEqual(second.revision_id, 2)
        self.assertEqual(second.published_at, BASE_TIME + timedelta(seconds=30))

        # The pinned old revision is unaffected by the new publish.
        self.assertEqual([str(v) for v in first.versions("api")], ["1.0.0"])
        self.assertEqual(
            [str(v) for v in catalog.current.versions("api")], ["1.0.0", "2.0.0"]
        )
        self.assertEqual([r.revision_id for r in catalog.history], [1, 2])
        self.assertIs(catalog.revision(1), first)

    def test_publish_changes_models_endpoint_rollover(self) -> None:
        clock = ManualClock(BASE_TIME)
        catalog = DiscoveryCatalog(clock)
        catalog.publish(
            [
                sv("api", "1.0.0", endpoints=(Endpoint("http://old"),)),
                sv("api", "2.0.0", endpoints=(Endpoint("http://new-2"),)),
            ]
        )
        second = catalog.publish_changes(
            upsert=[sv("api", "1.0.0", endpoints=(Endpoint("http://new-1"),))],
            remove=[("api", "2.0.0")],
        )
        self.assertEqual(second.revision_id, 2)
        self.assertEqual(
            [ep.address for ep in second.lookup("api", Version.parse("1.0.0")).endpoints],
            ["http://new-1"],
        )
        self.assertIsNone(second.lookup("api", Version.parse("2.0.0")))

        with self.assertRaises(CatalogError):
            catalog.publish_changes(remove=[("api", "9.9.9")])

    def test_with_endpoint_change_helper(self) -> None:
        first = make_revision({"api": {"1.0.0": ["http://old"]}})
        updated = DiscoveryCatalog.with_endpoint_change(
            first,
            revision_id=2,
            published_at=BASE_TIME + timedelta(minutes=1),
            service="api",
            version=Version.parse("1.0.0"),
            new_endpoints=(Endpoint("http://new"),),
        )
        self.assertEqual(
            [ep.address for ep in updated.lookup("api", Version.parse("1.0.0")).endpoints],
            ["http://new"],
        )
        self.assertEqual(
            [ep.address for ep in first.lookup("api", Version.parse("1.0.0")).endpoints],
            ["http://old"],
        )


if __name__ == "__main__":
    unittest.main()
