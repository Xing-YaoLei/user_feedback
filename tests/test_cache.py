"""Tests for the TTL negative cache and evidence-correspondence reuse rule."""

import unittest

from service_discovery.cache import NegativeResultCache
from service_discovery.clock import FakeClock
from service_discovery.directory import parse_directory
from service_discovery.ranges import KeyRange


def certificate_for_two_shards(clock: FakeClock, ttl: float = 30.0):
    directory = parse_directory(
        {
            "version": 1,
            "shards": {"alpha": [[0, 100]], "beta": [[100, 200]]},
        }
    )
    cache = NegativeResultCache(clock=clock, ttl=ttl)
    cache.remember_empty_query(KeyRange(0, 200), 1, directory.plan(KeyRange(0, 200)).pieces)
    return cache, directory


class TestNegativeCache(unittest.TestCase):
    def test_exact_piece_hit(self):
        clock = FakeClock(0.0)
        cache, _ = certificate_for_two_shards(clock)
        fragments = cache.find("alpha", KeyRange(0, 100))
        self.assertEqual(len(fragments), 1)
        self.assertEqual(fragments[0].covered_range, KeyRange(0, 100))
        self.assertEqual(fragments[0].evidence.dir_version, 1)
        self.assertEqual(cache.stats.range_lookups, 1)
        self.assertEqual(cache.stats.covered_lookups, 1)

    def test_narrower_scope_is_covered_by_certificate(self):
        clock = FakeClock(0.0)
        cache, _ = certificate_for_two_shards(clock)
        fragments = cache.find("alpha", KeyRange(10, 40))
        self.assertEqual([f.covered_range for f in fragments], [KeyRange(10, 40)])

    def test_expanded_scope_returns_only_certified_overlap(self):
        clock = FakeClock(0.0)
        cache, _ = certificate_for_two_shards(clock)
        fragments = cache.find("alpha", KeyRange(0, 150))
        self.assertEqual([f.covered_range for f in fragments], [KeyRange(0, 100)])
        # The residual [100,150) is not covered by alpha's evidence.
        from service_discovery.ranges import subtract_many

        residual = subtract_many(KeyRange(0, 150), [f.covered_range for f in fragments])
        self.assertEqual(residual, (KeyRange(100, 150),))

    def test_different_shard_identity_has_no_corresponding_evidence(self):
        """After reassignment, a new shard owning the same range is a miss."""
        clock = FakeClock(0.0)
        cache, _ = certificate_for_two_shards(clock)
        # gamma did not exist in v1 and now owns [120, 200).
        self.assertEqual(cache.find("gamma", KeyRange(120, 200)), ())
        # beta's evidence only corresponds to beta itself.
        self.assertEqual(cache.find("beta", KeyRange(100, 200))[0].covered_range,
                         KeyRange(100, 200))

    def test_ttl_expiry(self):
        clock = FakeClock(0.0)
        cache, _ = certificate_for_two_shards(clock, ttl=10.0)
        self.assertTrue(cache.certificates()[0].is_fresh(9.9))
        self.assertFalse(cache.certificates()[0].is_fresh(10.0))
        clock.advance(10.0)
        self.assertEqual(cache.find("alpha", KeyRange(0, 100)), ())
        # Expired certificate was lazily purged.
        self.assertEqual(len(cache), 0)
        self.assertEqual(cache.stats.certificates_purged, 1)

    def test_purge_and_clear(self):
        clock = FakeClock(0.0)
        cache, _ = certificate_for_two_shards(clock, ttl=1.0)
        clock.advance(5)
        removed = cache.purge_expired()
        self.assertEqual(removed, 1)
        self.assertEqual(len(cache), 0)
        cache.clear()  # idempotent

    def test_invalid_ttl(self):
        with self.assertRaises(ValueError):
            NegativeResultCache(ttl=0)

    def test_multiple_certificates_and_stats(self):
        clock = FakeClock(0.0)
        cache = NegativeResultCache(clock=clock, ttl=30)
        cache.remember_empty_query(KeyRange(0, 10), 1, [])
        cache.remember_empty_query(KeyRange(10, 20), 1, [])
        self.assertEqual(len(cache), 2)
        self.assertEqual(cache.stats.certificates_written, 2)
        # Empty pieces list means no per-shard evidence -> no fragment hits.
        self.assertEqual(cache.find("anything", KeyRange(0, 20)), ())


if __name__ == "__main__":
    unittest.main()
