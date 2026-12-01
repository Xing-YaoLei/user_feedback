"""Tests for the aggregation policy and the negative-cache invariants.

Covers the requirements from CODE-229 / the task brief:

* empty is cacheable only when every relevant shard explicitly returns empty
  at the same directory version;
* any unavailable/late/version-mismatched shard leaves explicit unknown ranges;
* instances are returned together with uncovered ranges;
* old cache survives scope/reassignment changes only where evidence still
  corresponds (same shard identity covering the current fragment);
* the late-old-shard + simultaneous-new-shard-timeout race stays UNKNOWN.
"""

import unittest

from service_discovery.aggregator import DiscoveryClient, discover
from service_discovery.clock import FakeClock
from service_discovery.directory import parse_directory
from service_discovery.errors import ShardTimeout
from service_discovery.model import Instance, QueryStatus, UnknownReason
from service_discovery.ranges import KeyRange
from service_discovery.transport import InMemoryShardTransport, ScriptedCall, ScriptedTransport

DIR_V1 = {
    "version": 1,
    "shards": {"alpha": [[0, 100]], "beta": [[100, 200]]},
}

DIR_V2_RACE = {
    "version": 2,
    "shards": {"old-shard": [[0, 100]], "new-shard": [[100, 200]]},
}

DIR_V2_RESHUFFLED = {
    "version": 2,
    "shards": {"alpha": [[0, 120]], "gamma": [[120, 200]]},
}


def empty_transport_v1() -> ScriptedTransport:
    return ScriptedTransport(
        {
            "alpha": [ScriptedCall.empty("alpha", 1, at=1.0)],
            "beta": [ScriptedCall.empty("beta", 1, at=1.0)],
        }
    )


class TestAllEmptyCaching(unittest.TestCase):
    def test_all_relevant_shards_same_version_empty_caches(self):
        clock = FakeClock(0.0)
        transport = empty_transport_v1()
        client = DiscoveryClient(transport, clock=clock, timeout=5.0, cache_ttl=30.0)

        result = client.query(KeyRange(0, 200), parse_directory(DIR_V1))

        self.assertIs(result.status, QueryStatus.EMPTY_CONFIRMED)
        self.assertTrue(result.confirmed_empty)
        self.assertTrue(result.complete)
        self.assertEqual(result.instances, ())
        self.assertEqual(result.empty_ranges, (KeyRange(0, 200),))
        self.assertTrue(result.cached_certificate_written)
        self.assertEqual(len(client.cache), 1)
        cert = client.cache.certificates()[0]
        self.assertEqual(cert.dir_version, 1)
        self.assertEqual(cert.scope, KeyRange(0, 200))
        self.assertEqual(
            sorted((p.shard_id, p.range) for p in cert.pieces),
            [("alpha", KeyRange(0, 100)), ("beta", KeyRange(100, 200))],
        )
        # Both shards were queried with the query directory version.
        self.assertEqual(
            [(c.shard_id, c.range, c.dir_version) for c in transport.calls],
            [("alpha", KeyRange(0, 100), 1), ("beta", KeyRange(100, 200), 1)],
        )

    def test_cache_reuse_within_ttl_makes_no_fanout(self):
        clock = FakeClock(0.0)
        transport = empty_transport_v1()
        client = DiscoveryClient(transport, clock=clock, cache_ttl=30.0)

        first = client.query((0, 200), parse_directory(DIR_V1))
        self.assertTrue(first.confirmed_empty)
        self.assertEqual(len(transport.calls), 2)

        clock.advance(10)
        second = client.query((0, 200), parse_directory(DIR_V1))
        self.assertIs(second.status, QueryStatus.EMPTY_CONFIRMED)
        self.assertEqual(len(transport.calls), 2, "second query must be served from cache")
        self.assertEqual(len(second.cache_hits), 2)
        self.assertFalse(second.cached_certificate_written)
        self.assertEqual(client.cache.stats.range_lookups, 4)  # 2 pieces x 2 queries

    def test_expired_cache_triggers_refetch_and_new_certificate(self):
        clock = FakeClock(0.0)
        transport = InMemoryShardTransport({})  # every shard answers explicit empty
        client = DiscoveryClient(transport, clock=clock, cache_ttl=30.0)
        directory = parse_directory(DIR_V1)

        r1 = client.query(KeyRange(0, 200), directory)
        self.assertTrue(r1.confirmed_empty)
        self.assertEqual(len(transport.calls), 2)
        self.assertEqual(client.cache.stats.certificates_written, 1)

        clock.advance(10)
        r2 = client.query(KeyRange(0, 200), directory)
        self.assertTrue(r2.confirmed_empty)
        self.assertEqual(len(transport.calls), 2, "within TTL -> cache only")

        clock.advance(21)  # t=31 > ttl 30
        r3 = client.query(KeyRange(0, 200), directory)
        self.assertTrue(r3.confirmed_empty)
        self.assertEqual(len(transport.calls), 4, "after TTL -> full refetch")
        self.assertEqual(client.cache.stats.certificates_written, 2)
        self.assertEqual(client.cache.stats.certificates_purged, 1)
        self.assertEqual(client.cache.certificates()[0].dir_version, 1)


class TestPartialFailuresStayUnknown(unittest.TestCase):
    def test_one_timeout_marks_its_range_unknown_and_no_cache(self):
        transport = ScriptedTransport(
            {
                "alpha": [ScriptedCall.empty("alpha", 1, at=0.5)],
                "beta": [ScriptedCall.timeout(at=5.0)],
            }
        )
        client = DiscoveryClient(transport, clock=FakeClock(0.0), timeout=5.0)
        result = client.query(KeyRange(0, 200), parse_directory(DIR_V1))

        self.assertIs(result.status, QueryStatus.PARTIAL)
        self.assertFalse(result.confirmed_empty)
        self.assertEqual(result.empty_ranges, (KeyRange(0, 100),))
        self.assertEqual(result.unknown_ranges, (KeyRange(100, 200),))
        unknown = result.unknown[0]
        self.assertEqual(unknown.shard_id, "beta")
        self.assertEqual(unknown.reasons, (UnknownReason.TIMEOUT,))
        self.assertEqual(len(client.cache), 0)
        self.assertEqual(client.cache.stats.certificates_written, 0)

    def test_shard_unavailable(self):
        transport = ScriptedTransport(
            {
                "alpha": [ScriptedCall.empty("alpha", 1)],
                "beta": [ScriptedCall.unavailable("connection refused")],
            }
        )
        client = DiscoveryClient(transport, clock=FakeClock(0.0))
        result = client.query(KeyRange(0, 200), parse_directory(DIR_V1))
        self.assertEqual(result.status, QueryStatus.PARTIAL)
        self.assertEqual(
            result.unknown[0].reasons, (UnknownReason.UNAVAILABLE,)
        )
        self.assertIn("connection refused", result.unknown[0].detail)
        self.assertEqual(len(client.cache), 0)

    def test_protocol_error_and_raw_malformed_payload(self):
        transport = ScriptedTransport(
            {
                "alpha": [ScriptedCall.protocol_error("bad payload")],
                "beta": [ScriptedCall.raw("{not-json", at=0.1)],
            }
        )
        client = DiscoveryClient(transport, clock=FakeClock(0.0))
        result = client.query(KeyRange(0, 200), parse_directory(DIR_V1))
        self.assertIs(result.status, QueryStatus.UNKNOWN)
        self.assertEqual(result.unknown_ranges, (KeyRange(0, 200),))
        reasons = {item.shard_id: item.reasons for item in result.unknown}
        self.assertEqual(reasons["alpha"], (UnknownReason.PROTOCOL_ERROR,))
        self.assertEqual(reasons["beta"], (UnknownReason.PROTOCOL_ERROR,))
        self.assertEqual(len(client.cache), 0)

    def test_version_mismatch_breaks_same_version_empty_rule(self):
        """Both shards return explicit empty, but at different versions."""
        transport = ScriptedTransport(
            {
                "alpha": [ScriptedCall.empty("alpha", 2, at=0.5)],
                "beta": [ScriptedCall.empty("beta", 1, at=0.5)],  # stale v1
            }
        )
        client = DiscoveryClient(transport, clock=FakeClock(0.0), timeout=5.0)
        result = client.query(KeyRange(0, 200), parse_directory(DIR_V1 | {"version": 2}))

        self.assertIs(result.status, QueryStatus.PARTIAL)
        self.assertEqual(result.empty_ranges, (KeyRange(0, 100),))
        self.assertEqual(result.unknown_ranges, (KeyRange(100, 200),))
        beta_unknown = next(u for u in result.unknown if u.shard_id == "beta")
        self.assertEqual(beta_unknown.reasons, (UnknownReason.VERSION_MISMATCH,))
        self.assertEqual(len(client.cache), 0)
        self.assertEqual(len(result.discarded), 1)
        self.assertEqual(result.discarded[0].response.is_empty, True)

    def test_unassigned_scope_fragment_is_unknown(self):
        directory = parse_directory({"version": 1, "shards": {"alpha": [[0, 100]]}})
        transport = ScriptedTransport(
            {"alpha": [ScriptedCall.empty("alpha", 1)]}
        )
        client = DiscoveryClient(transport, clock=FakeClock(0.0))
        result = client.query(KeyRange(0, 200), directory)
        self.assertIs(result.status, QueryStatus.PARTIAL)
        self.assertEqual(result.unknown_ranges, (KeyRange(100, 200),))
        self.assertEqual(
            result.unknown[0].reasons, (UnknownReason.NO_ASSIGNMENT,)
        )
        self.assertEqual(
            [(c.shard_id, c.range) for c in transport.calls],
            [("alpha", KeyRange(0, 100))],
        )


class TestHeadlineLateRace(unittest.TestCase):
    def test_late_old_empty_and_new_timeout_is_unknown_not_empty(self):
        clock = FakeClock(0.0)
        transport = ScriptedTransport(
            {
                # Old shard's explicit-empty payload is a stale v1 document and
                # arrives at t=12s, after the 10s deadline.
                "old-shard": [
                    ScriptedCall.raw(
                        {"shard_id": "old-shard", "dir_version": 1, "status": "empty"},
                        at=12.0,
                    )
                ],
                # New shard times out exactly at the deadline.
                "new-shard": [ScriptedCall.timeout(at=10.0)],
            }
        )
        client = DiscoveryClient(transport, clock=clock, timeout=10.0, cache_ttl=30.0)

        result = client.query(KeyRange(0, 200), parse_directory(DIR_V2_RACE))

        # The caller-facing distinction: this is UNKNOWN, never confirmed empty.
        self.assertIs(result.status, QueryStatus.UNKNOWN)
        self.assertFalse(result.confirmed_empty)
        self.assertFalse(result.complete)
        self.assertEqual(result.instances, ())
        self.assertEqual(result.empty_ranges, ())
        self.assertEqual(result.unknown_ranges, (KeyRange(0, 200),))

        by_range = {item.range: item for item in result.unknown}
        old = by_range[KeyRange(0, 100)]
        new = by_range[KeyRange(100, 200)]
        self.assertEqual(old.shard_id, "old-shard")
        self.assertIn(UnknownReason.LATE_RESPONSE, old.reasons)
        self.assertIn(UnknownReason.VERSION_MISMATCH, old.reasons)
        self.assertEqual(new.reasons, (UnknownReason.TIMEOUT,))

        # The late empty answer is surfaced for diagnostics but never used.
        self.assertEqual(len(result.late), 1)
        self.assertTrue(result.late[0].response.is_empty)
        self.assertEqual(result.late[0].response.dir_version, 1)
        self.assertEqual(result.late[0].arrived_at, 12.0)
        self.assertEqual(len(result.discarded), 1)

        # Nothing was cached as empty, and the late evidence is not retrievable.
        self.assertEqual(len(client.cache), 0)
        self.assertEqual(client.cache.stats.certificates_written, 0)
        self.assertEqual(
            client.cache.find("old-shard", KeyRange(0, 100)), ()
        )

        # Fan-out really targeted the v2 relevant shards/ranges/version.
        self.assertEqual(
            [(c.shard_id, c.range, c.dir_version) for c in transport.calls],
            [
                ("old-shard", KeyRange(0, 100), 2),
                ("new-shard", KeyRange(100, 200), 2),
            ],
        )

    def test_same_version_late_empty_alone_is_still_unknown(self):
        """Deadline qualification is independent of the version check."""
        transport = ScriptedTransport(
            {
                "old-shard": [
                    ScriptedCall.empty("old-shard", 2, at=11.0)  # v2 but late
                ],
                "new-shard": [ScriptedCall.timeout(at=10.0)],
            }
        )
        client = DiscoveryClient(transport, clock=FakeClock(0.0), timeout=10.0)
        result = client.query(KeyRange(0, 200), parse_directory(DIR_V2_RACE))
        self.assertIs(result.status, QueryStatus.UNKNOWN)
        old = next(u for u in result.unknown if u.shard_id == "old-shard")
        self.assertEqual(old.reasons, (UnknownReason.LATE_RESPONSE,))
        self.assertEqual(len(client.cache), 0)

    def test_timely_response_at_deadline_boundary_is_used(self):
        """An arrival exactly at the deadline is still timely."""
        transport = ScriptedTransport(
            {
                "old-shard": [ScriptedCall.empty("old-shard", 2, at=10.0)],
                "new-shard": [ScriptedCall.empty("new-shard", 2, at=10.0)],
            }
        )
        client = DiscoveryClient(transport, clock=FakeClock(0.0), timeout=10.0)
        result = client.query(KeyRange(0, 200), parse_directory(DIR_V2_RACE))
        self.assertIs(result.status, QueryStatus.EMPTY_CONFIRMED)
        self.assertTrue(result.cached_certificate_written)


class TestInstancesAndCoverage(unittest.TestCase):
    def test_instances_returned_with_unknown_uncovered_range(self):
        transport = ScriptedTransport(
            {
                "alpha": [
                    ScriptedCall.instances(
                        "alpha",
                        1,
                        [Instance(id="inst-1", address="10.0.0.1:8080", labels={"zone": "a"})],
                        at=0.5,
                    )
                ],
                "beta": [ScriptedCall.unavailable("boom")],
            }
        )
        client = DiscoveryClient(transport, clock=FakeClock(0.0))
        result = client.query(KeyRange(0, 200), parse_directory(DIR_V1))

        self.assertIs(result.status, QueryStatus.PARTIAL)
        self.assertEqual([i.id for i in result.instances], ["inst-1"])
        obs = result.observations[0]
        self.assertEqual(obs.shard_id, "alpha")
        self.assertEqual(obs.range, KeyRange(0, 100))
        self.assertEqual(result.unknown_ranges, (KeyRange(100, 200),))
        # Instance answers never create a negative certificate.
        self.assertEqual(len(client.cache), 0)

    def test_inmemory_data_adapter_end_to_end(self):
        store = {
            "alpha": {5: Instance("inst-a", "10.0.0.1:8080")},
            "beta": {150: Instance("inst-b", "10.0.0.2:8080")},
        }
        transport = InMemoryShardTransport(store)
        client = DiscoveryClient(transport, clock=FakeClock(0.0))
        result = client.query((0, 200), parse_directory(DIR_V1))
        self.assertIs(result.status, QueryStatus.INSTANCES)
        self.assertEqual([i.id for i in result.instances], ["inst-a", "inst-b"])
        self.assertEqual(result.unknown_ranges, ())

        # A range with no keys is a confirmed empty via the data adapter and
        # gets cached.
        empty_result = client.query(KeyRange(10, 40), parse_directory(DIR_V1))
        self.assertTrue(empty_result.confirmed_empty)
        self.assertTrue(empty_result.cached_certificate_written)

    def test_inmemory_fault_injection(self):
        transport = InMemoryShardTransport(
            {"alpha": {}, "beta": {}},
            faults={"beta": ShardTimeout("simulated timeout")},
        )
        client = DiscoveryClient(transport, clock=FakeClock(0.0))
        result = client.query(KeyRange(0, 200), parse_directory(DIR_V1))
        self.assertIs(result.status, QueryStatus.PARTIAL)
        beta_unknown = next(u for u in result.unknown if u.shard_id == "beta")
        self.assertEqual(beta_unknown.reasons, (UnknownReason.TIMEOUT,))


class TestCacheReuseAcrossTopologyAndScope(unittest.TestCase):
    def test_rebalance_reuse_only_for_corresponding_shard_evidence(self):
        clock = FakeClock(0.0)
        v1_transport = empty_transport_v1()
        client = DiscoveryClient(v1_transport, clock=clock, cache_ttl=30.0)
        v1 = parse_directory(DIR_V1)
        v2 = parse_directory(DIR_V2_RESHUFFLED)

        first = client.query(KeyRange(0, 200), v1)
        self.assertTrue(first.confirmed_empty)
        self.assertEqual(len(client.cache), 1)

        # Rebalance: alpha keeps [0,120) (old evidence covers [0,100));
        # gamma replaces beta on [120,200) with no prior evidence.
        v2_transport = ScriptedTransport(
            {
                "alpha": [ScriptedCall.empty("alpha", 2, at=1.0)],
                "gamma": [ScriptedCall.empty("gamma", 2, at=1.0)],
            }
        )
        client.transport = v2_transport
        reshuffled = client.query(KeyRange(0, 200), v2)

        self.assertIs(reshuffled.status, QueryStatus.EMPTY_CONFIRMED)
        self.assertEqual(
            [(c.shard_id, c.range, c.dir_version) for c in v2_transport.calls],
            [("alpha", KeyRange(100, 120), 2), ("gamma", KeyRange(120, 200), 2)],
        )
        reused = {(h.shard_id, h.reused_range, h.evidence_version) for h in reshuffled.cache_hits}
        self.assertIn(("alpha", KeyRange(0, 100), 1), reused)
        self.assertTrue(all(h.shard_id != "gamma" for h in reshuffled.cache_hits))
        # Mixed evidence does not mint a new whole-scope certificate.
        self.assertEqual(len(client.cache), 1)
        self.assertEqual(client.cache.certificates()[0].dir_version, 1)

        # A narrower v2 query fully inside alpha's retained + certified range
        # is served entirely from the old evidence with zero new calls.
        narrow = client.query(KeyRange(0, 100), v2)
        self.assertTrue(narrow.confirmed_empty)
        self.assertEqual(len(v2_transport.calls), 2)

    def test_scope_expansion_uses_cache_for_overlap_and_queries_rest(self):
        clock = FakeClock(0.0)
        client = DiscoveryClient(empty_transport_v1(), clock=clock, cache_ttl=30.0)
        client.query(KeyRange(0, 200), parse_directory(DIR_V1))

        # Current directory still spans [0,200); client now asks [0,250).
        v2_transport = ScriptedTransport(
            {
                "alpha": [ScriptedCall.empty("alpha", 1)],
                "beta": [ScriptedCall.empty("beta", 1)],
            }
        )
        client.transport = v2_transport
        expanded = client.query(KeyRange(0, 250), parse_directory(DIR_V1))

        self.assertIs(expanded.status, QueryStatus.PARTIAL)
        self.assertEqual(expanded.empty_ranges, (KeyRange(0, 200),))
        self.assertEqual(expanded.unknown_ranges, (KeyRange(200, 250),))
        # Only the uncertified suffix? No: [0,200) is fully certified by the
        # old certificate for this exact directory version, so no live calls
        # are needed for assigned pieces; [200,250) is unassigned.
        self.assertEqual(v2_transport.calls, [])

    def test_changed_scope_into_new_shard_ranges_fetches_fresh(self):
        """Scope growth that crosses into a shard not covered by the cert."""
        clock = FakeClock(0.0)
        # v1 cert covers only [0,100) via alpha.
        directory_v1_narrow = parse_directory(
            {"version": 1, "shards": {"alpha": [[0, 100]]}}
        )
        client = DiscoveryClient(
            ScriptedTransport({"alpha": [ScriptedCall.empty("alpha", 1)]}),
            clock=clock,
        )
        client.query(KeyRange(0, 100), directory_v1_narrow)
        self.assertEqual(len(client.cache), 1)

        # New scope [0,200) with a directory where beta owns [100,200).
        directory_v1_wide = parse_directory(
            {"version": 1, "shards": {"alpha": [[0, 100]], "beta": [[100, 200]]}}
        )
        transport = ScriptedTransport(
            {"beta": [ScriptedCall.empty("beta", 1)]}  # alpha fully cached
        )
        client.transport = transport
        result = client.query(KeyRange(0, 200), directory_v1_wide)
        self.assertTrue(result.confirmed_empty)
        self.assertEqual([(c.shard_id, c.range) for c in transport.calls],
                         [("beta", KeyRange(100, 200))])
        self.assertEqual(len(result.cache_hits), 1)


class TestConvenienceEntry(unittest.TestCase):
    def test_discover_one_shot(self):
        result = discover(
            (0, 10),
            parse_directory({"version": 0, "shards": {"a": [[0, 10]]}}),
            ScriptedTransport({"a": [ScriptedCall.empty("a", 0)]}),
            clock=FakeClock(0.0),
        )
        self.assertTrue(result.confirmed_empty)


if __name__ == "__main__":
    unittest.main()
