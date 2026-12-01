import unittest

from catalog_resolver import (
    Endpoint,
    ScriptedReachability,
    StaticReachability,
    Version,
)
from catalog_resolver.reachability import has_reachable_endpoint

from _support import make_revision


class ReachabilityTests(unittest.TestCase):
    def test_all_reachable(self) -> None:
        probe = StaticReachability.all_reachable()
        revision = make_revision({"api": {"1.0.0": ["http://a", "http://b"]}})
        sv = revision.lookup("api", Version.parse("1.0.0"))
        self.assertEqual(
            probe.reachable_endpoints("api", Version.parse("1.0.0"), sv.endpoints),
            sv.endpoints,
        )
        self.assertTrue(has_reachable_endpoint(sv, probe))

    def test_unreachable_by_service_version(self) -> None:
        probe = StaticReachability(frozenset({("api", "2.0.0")}))
        revision = make_revision(
            {"api": {"1.0.0": ["http://a"], "2.0.0": ["http://b"]}}
        )
        old = revision.lookup("api", Version.parse("1.0.0"))
        new = revision.lookup("api", Version.parse("2.0.0"))
        self.assertTrue(has_reachable_endpoint(old, probe))
        self.assertFalse(has_reachable_endpoint(new, probe))
        self.assertEqual(
            probe.reachable_endpoints("api", Version.parse("2.0.0"), new.endpoints),
            (),
        )

    def test_unreachable_whole_service(self) -> None:
        probe = StaticReachability(frozenset({"api"}))
        revision = make_revision({"api": {"1.0.0": ["http://a"]}, "web": {"1.0.0": ["http://w"]}})
        sv = revision.lookup("api", Version.parse("1.0.0"))
        self.assertFalse(has_reachable_endpoint(sv, probe))
        web = revision.lookup("web", Version.parse("1.0.0"))
        self.assertTrue(has_reachable_endpoint(web, probe))

    def test_scripted_probe_simulates_flapping(self) -> None:
        flips = {"down": True}

        def decide(service, version, endpoints):
            if service == "api" and flips["down"]:
                return ()
            return endpoints

        probe = ScriptedReachability(decide)
        revision = make_revision({"api": {"1.0.0": ["http://a"]}})
        sv = revision.lookup("api", Version.parse("1.0.0"))
        self.assertFalse(has_reachable_endpoint(sv, probe))
        flips["down"] = False
        self.assertTrue(has_reachable_endpoint(sv, probe))
        self.assertEqual(probe.calls, [("api", "1.0.0"), ("api", "1.0.0")])

    def test_endpoint_validation(self) -> None:
        with self.assertRaises(ValueError):
            Endpoint("")


if __name__ == "__main__":
    unittest.main()
