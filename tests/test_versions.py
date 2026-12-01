import unittest

from catalog_resolver import Version, VersionError, VersionRange
from catalog_resolver.versions import Constraint


class VersionTests(unittest.TestCase):
    def test_parse_and_ordering(self) -> None:
        self.assertEqual(str(Version.parse("1.2.3")), "1.2.3")
        self.assertTrue(Version.parse("1.10.0") > Version.parse("1.9.0"))
        self.assertTrue(Version.parse("2.0.0") > Version.parse("1.99.99"))
        self.assertTrue(Version.parse("1") < Version.parse("1.0.1"))
        self.assertEqual(Version.parse("1.2"), Version.parse("1.2.0"))
        self.assertEqual(hash(Version.parse("1.2")), hash(Version.parse("1.2.0")))

    def test_prerelease_sorts_below_release(self) -> None:
        self.assertTrue(Version.parse("1.0.0-rc1") < Version.parse("1.0.0"))
        self.assertTrue(Version.parse("1.0.0-rc1") < Version.parse("1.0.0-rc2"))
        self.assertTrue(Version.parse("1.0.0-rc2") > Version.parse("1.0.0-rc1"))
        self.assertEqual(str(Version.parse("2.0.0-beta.1")), "2.0.0-beta.1")

    def test_invalid_versions(self) -> None:
        for bad in ("", "1.", ".1", "v1.0", "1.0.x", "1..0", "-1.0"):
            with self.subTest(bad=bad):
                with self.assertRaises(VersionError):
                    Version.parse(bad)

    def test_sorted_descending(self) -> None:
        versions = [Version.parse(text) for text in ("1.0.0", "2.0.0-rc1", "1.5.0", "2.0.0")]
        self.assertEqual(
            [str(v) for v in sorted(versions, reverse=True)],
            ["2.0.0", "2.0.0-rc1", "1.5.0", "1.0.0"],
        )


class VersionRangeTests(unittest.TestCase):
    def test_constraint_matching(self) -> None:
        self.assertTrue(Constraint.parse("==1.2.0").matches(Version.parse("1.2.0")))
        self.assertTrue(Constraint.parse("=1.2.0").matches(Version.parse("1.2.0")))
        self.assertTrue(Constraint.parse("1.2.0").matches(Version.parse("1.2.0")))
        self.assertFalse(Constraint.parse("!=1.2.0").matches(Version.parse("1.2.0")))
        self.assertTrue(Constraint.parse(">=1.2.0").matches(Version.parse("1.2.0")))
        self.assertFalse(Constraint.parse(">1.2.0").matches(Version.parse("1.2.0")))
        self.assertTrue(Constraint.parse("<2").matches(Version.parse("1.99")))
        self.assertFalse(Constraint.parse("<=1.2").matches(Version.parse("1.2.1")))

    def test_range_intersection(self) -> None:
        rng = VersionRange.parse(">=1.0.0,<2.0.0")
        self.assertTrue(rng.matches(Version.parse("1.5")))
        self.assertFalse(rng.matches(Version.parse("2.0.0")))
        self.assertFalse(rng.matches(Version.parse("0.9.9")))
        self.assertEqual(str(rng), ">=1.0.0,<2.0.0")

    def test_wildcard(self) -> None:
        for text in ("", "*", None):
            rng = VersionRange.parse(text)
            self.assertTrue(rng.matches(Version.parse("999.0.0")))
            self.assertEqual(str(rng), "*")
            self.assertFalse(rng.is_empty())

    def test_empty_ranges_detected(self) -> None:
        self.assertTrue(VersionRange.parse(">=2.0.0,<1.0.0").is_empty())
        self.assertTrue(VersionRange.parse(">1.0.0,<1.0.0").is_empty())
        self.assertTrue(VersionRange.parse(">1.0.0,<=1.0.0").is_empty())
        self.assertTrue(VersionRange.parse("==1.0.0,==2.0.0").is_empty())
        self.assertTrue(VersionRange.parse("==1.0.0,>1.0.0").is_empty())

    def test_non_empty_ranges(self) -> None:
        for text in (">=1.0.0,<2.0.0", "==1.0.0", "!=1.0.0,>=1.0.0", ">=1.0.0,<=1.0.0"):
            self.assertFalse(VersionRange.parse(text).is_empty(), text)

    def test_exclusion_with_inequality(self) -> None:
        rng = VersionRange.parse("!=1.2.0,>=1.0.0,<2.0.0")
        self.assertFalse(rng.matches(Version.parse("1.2.0")))
        self.assertTrue(rng.matches(Version.parse("1.2.1")))

    def test_invalid_range(self) -> None:
        with self.assertRaises(VersionError):
            VersionRange.parse("not-a-range")


if __name__ == "__main__":
    unittest.main()
