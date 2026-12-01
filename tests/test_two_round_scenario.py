"""Acceptance-style assertions for the exact scenario in the task brief.

The scenario is built by ``leasecoord.scenario.run_two_round_scenario`` using
only the public coordinator/reader/transport interfaces and a virtual clock.
These tests pin down:

* when each of the two rounds publishes (t=10 and t=21 virtual seconds);
* the values nodes read from cache at every checkpoint (v0 -> v1 -> v2);
* one holder actively confirming while the other disconnects and is closed by
  its lease deadline;
* the disconnected gen-0 holder's confirmation arriving late, during round 2,
  and being safely recorded without changing round 2's outcome;
* lease requests parked during a wait being fulfilled with the new generation.
"""

from __future__ import annotations

import json
import pathlib
import sys
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from leasecoord.scenario import run_two_round_scenario  # noqa: E402


class TwoRoundScenarioTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.report = run_two_round_scenario()
        cls.obs = {cp.label: cp.observations for cp in cls.report.checkpoints}

    # -- headline timing and values --------------------------------------

    def test_two_round_publish_times_are_exact(self) -> None:
        self.assertEqual(
            self.report.publish_times(), {"round1": 10.0, "round2": 21.0}
        )
        events = self.report.coordinator.events_of("publication_published")
        self.assertEqual(
            [(e.at, e.detail["generation"], e.detail["value"]) for e in events],
            [(10.0, 1, "v1"), (21.0, 2, "v2")],
        )
        self.assertEqual(self.report.round1.publish_reason, "mixed_ack_and_expiry")
        self.assertEqual(self.report.round2.publish_reason, "mixed_ack_and_expiry")
        self.assertEqual(self.report.coordinator.generation, 2)
        self.assertEqual(self.report.coordinator.value, "v2")

    def test_initial_cache_reads_serve_v0_under_gen0_leases(self) -> None:
        cp = self.obs["00_initial_leases"]
        self.assertEqual(cp["coordinator_generation"], 0)
        self.assertEqual(cp["coordinator_value"], "v0")
        self.assertEqual(cp["alice_read"], "v0")
        self.assertEqual(cp["bob_read"], "v0")
        self.assertEqual(cp["alice_deadline"], 10.0)
        self.assertEqual(cp["bob_deadline"], 10.0)
        self.assertEqual(cp["lease_count"], 2)

    # -- round 1 ----------------------------------------------------------

    def test_round1_write_stops_old_leases_and_parks_new_request(self) -> None:
        cp = self.obs["01_round1_write_started"]
        self.assertEqual(cp["round1_status"], "draining")
        self.assertEqual(cp["round1_target_generation"], 1)
        self.assertEqual(cp["coordinator_generation"], 0)  # not public yet
        self.assertEqual(cp["coordinator_value"], "v0")
        self.assertEqual(
            set(cp["drain_lease_ids"]),
            {self.obs["00_initial_leases"]["alice_lease"],
             self.obs["00_initial_leases"]["bob_lease"]},
        )
        self.assertTrue(cp["carol_pending"])
        self.assertEqual(cp["revocation_envelopes"], 2)

    def test_alice_actively_confirms_and_stops_old_reads(self) -> None:
        cp = self.obs["02_alice_confirmed"]
        self.assertEqual(cp["alice_notices"], 1)
        self.assertEqual(cp["alice_ack_outcome"], "recorded")
        self.assertEqual(cp["alice_cache_after_revoke"], "CACHE_MISS")
        self.assertTrue(cp["alice_cache_revoked"])
        self.assertFalse(cp["round1_published"])
        self.assertEqual(
            cp["round1_outstanding"],
            [self.obs["00_initial_leases"]["bob_lease"]],
        )

    def test_bob_disconnects_and_acks_are_queued_not_delivered(self) -> None:
        cp = self.obs["03_bob_disconnected_ack_queued"]
        self.assertFalse(cp["bob_connected"])
        self.assertEqual(cp["bob_notices_processed"], 1)
        self.assertEqual(cp["bob_cache_after_revoke"], "CACHE_MISS")
        self.assertTrue(cp["bob_cache_revoked"])
        self.assertEqual(cp["bob_outbox_size"], 1)
        self.assertEqual(cp["coordinator_inbox_size"], 0)
        self.assertEqual(cp["bob_lease_state"], "active")
        self.assertFalse(cp["round1_published"])

    def test_round1_still_draining_at_t9_before_deadline(self) -> None:
        cp = self.obs["09_before_bob_deadline"]
        self.assertEqual(cp["clock"], 9.0)
        self.assertFalse(cp["round1_published"])
        self.assertIsNone(cp["round1_published_at"])
        self.assertEqual(cp["bob_lease_state"], "active")
        self.assertFalse(cp["carol_pending_ready"])

    def test_round1_publishes_at_bob_deadline_and_carol_reads_v1(self) -> None:
        cp = self.obs["10_round1_published"]
        self.assertEqual(cp["clock"], 10.0)
        self.assertTrue(cp["round1_published"])
        self.assertEqual(cp["round1_published_at"], 10.0)
        self.assertEqual(cp["round1_reason"], "mixed_ack_and_expiry")
        self.assertEqual(cp["coordinator_generation"], 1)
        self.assertEqual(cp["coordinator_value"], "v1")
        self.assertEqual(cp["carol_read"], "v1")
        self.assertEqual(cp["carol_generation"], 1)
        self.assertEqual(cp["carol_deadline"], 20.0)  # t=10 + ttl 10
        self.assertEqual(cp["bob_lease_state"], "expired")

    def test_alice_reacquires_gen1_and_reads_v1(self) -> None:
        cp = self.obs["11_alice_reads_v1"]
        self.assertEqual(cp["clock"], 11.0)
        self.assertEqual(cp["alice_read"], "v1")
        self.assertEqual(cp["alice_generation"], 1)
        self.assertEqual(cp["alice_deadline"], 21.0)  # t=11 + ttl 10

    # -- round 2 and the late old-generation ack ---------------------------

    def test_round2_write_drains_gen1_holders_and_parks_dave(self) -> None:
        cp = self.obs["14_round2_write_started"]
        self.assertEqual(cp["clock"], 14.0)
        self.assertEqual(cp["round2_status"], "draining")
        self.assertEqual(cp["round2_target_generation"], 2)
        self.assertEqual(cp["coordinator_generation"], 1)
        self.assertEqual(cp["coordinator_value"], "v1")
        self.assertEqual(
            set(cp["drain_lease_ids"]),
            {cp["carol_lease"], cp["alice_lease"]},
        )
        # Nodes have not processed the new revocation yet: cache still serves
        # the current gen-1 value under their valid leases.
        self.assertEqual(cp["carol_cache_read_before_notice"], "v1")
        self.assertEqual(cp["alice_cache_read_before_notice"], "v1")
        self.assertTrue(cp["dave_pending"])

    def test_bobs_gen0_ack_arrives_late_during_round2_and_is_isolated(self) -> None:
        cp = self.obs["15_late_gen0_ack_during_round2"]
        self.assertEqual(cp["clock"], 15.0)
        self.assertTrue(cp["bob_connected"])
        self.assertEqual(len(cp["bob_flushed_envelopes"]), 1)
        self.assertEqual(cp["late_bob_outcome"], "late_after_expiry")
        self.assertFalse(cp["late_bob_accepted"])
        self.assertEqual(cp["late_bob_at"], 15.0)
        # Round 2 is untouched by the stale gen-0 acknowledgement.
        self.assertFalse(cp["round2_published"])
        self.assertEqual(
            set(cp["round2_outstanding"]),
            {self.obs["14_round2_write_started"]["carol_lease"],
             self.obs["14_round2_write_started"]["alice_lease"]},
        )
        self.assertEqual(cp["coordinator_generation"], 1)
        self.assertEqual(cp["coordinator_value"], "v1")

        bob_lease_0 = self.obs["00_initial_leases"]["bob_lease"]
        late_results = [
            r for r in self.report.ack_results if r.lease_id == bob_lease_0
        ]
        self.assertEqual(len(late_results), 1)
        self.assertEqual(late_results[0].outcome.value, "late_after_expiry")
        self.assertEqual(late_results[0].publication_id,
                         self.report.round1.publication_id)

        late_events = [
            e for e in self.report.coordinator.events
            if e.kind == "ack_late_after_expiry" and e.detail["generation"] == 0
        ]
        self.assertEqual(len(late_events), 1)
        self.assertEqual(late_events[0].at, 15.0)
        self.assertEqual(
            late_events[0].detail["current_publication"],
            self.report.round2.publication_id,
        )

    def test_carol_confirms_gen1_in_round2(self) -> None:
        cp = self.obs["16_carol_confirmed"]
        self.assertEqual(cp["carol_notices"], 1)
        self.assertEqual(cp["carol_ack_outcome"], "recorded")
        self.assertEqual(cp["carol_cache_after_revoke"], "CACHE_MISS")
        self.assertFalse(cp["round2_published"])
        self.assertEqual(
            cp["round2_outstanding"],
            [self.obs["14_round2_write_started"]["alice_lease"]],
        )

    def test_alice_disconnects_in_round2_and_her_ack_is_queued(self) -> None:
        cp = self.obs["17_alice_disconnected_ack_queued"]
        self.assertFalse(cp["alice_connected"])
        self.assertEqual(cp["alice_notices_processed"], 1)
        self.assertEqual(cp["alice_cache_after_revoke"], "CACHE_MISS")
        self.assertEqual(cp["alice_outbox_size"], 1)
        self.assertFalse(cp["round2_published"])
        self.assertEqual(
            cp["round2_outstanding"],
            [self.obs["14_round2_write_started"]["alice_lease"]],
        )

    def test_round2_still_draining_at_t20(self) -> None:
        cp = self.obs["20_before_alice_deadline"]
        self.assertEqual(cp["clock"], 20.0)
        self.assertFalse(cp["round2_published"])
        self.assertIsNone(cp["round2_published_at"])
        self.assertEqual(cp["alice_lease_state"], "active")
        self.assertEqual(cp["alice_deadline"], 21.0)
        self.assertFalse(cp["dave_pending_ready"])

    def test_round2_publishes_at_t21_and_dave_reads_v2(self) -> None:
        cp = self.obs["21_round2_published"]
        self.assertEqual(cp["clock"], 21.0)
        self.assertTrue(cp["round2_published"])
        self.assertEqual(cp["round2_published_at"], 21.0)
        self.assertEqual(cp["round2_reason"], "mixed_ack_and_expiry")
        self.assertEqual(cp["coordinator_generation"], 2)
        self.assertEqual(cp["coordinator_value"], "v2")
        self.assertEqual(cp["dave_read"], "v2")
        self.assertEqual(cp["dave_generation"], 2)
        self.assertEqual(cp["dave_deadline"], 31.0)  # t=21 + ttl 10
        self.assertEqual(cp["alice_lease_state"], "expired")

    def test_final_checkpoint_all_nodes_read_v2_on_gen2(self) -> None:
        cp = self.obs["22_final_all_on_gen2"]
        self.assertEqual(cp["clock"], 22.0)
        self.assertEqual(cp["bob_read"], "v2")
        self.assertEqual(cp["alice_read"], "v2")
        self.assertEqual(cp["carol_read"], "v2")
        self.assertEqual(cp["dave_read"], "v2")
        self.assertEqual(cp["bob_generation"], 2)
        self.assertEqual(cp["alice_generation"], 2)
        self.assertEqual(cp["carol_generation"], 2)
        self.assertEqual(cp["dave_generation"], 2)
        self.assertTrue(cp["all_grants_gen2"])
        self.assertEqual(cp["coordinator_generation"], 2)
        self.assertEqual(cp["coordinator_value"], "v2")
        # Alice's queued gen-1 ack is flushed after round 2 already published.
        self.assertEqual(cp["late_alice_gen1_outcome"], "late_after_expiry")
        self.assertEqual(cp["late_alice_gen1_at"], 22.0)
        # Full acknowledgement verdict sequence across the run:
        # alice gen0 recorded @2, bob gen0 late @15, carol gen1 recorded @16,
        # alice gen1 late @22.
        self.assertEqual(
            cp["ack_result_outcomes"],
            ["recorded", "late_after_expiry", "recorded", "late_after_expiry"],
        )

    # -- repeatability / serializability ---------------------------------

    def test_report_is_json_serializable_and_repeatable(self) -> None:
        payload = self.report.to_dict()
        encoded = json.dumps(payload, ensure_ascii=False)
        self.assertIn("10.0", encoded)
        self.assertIn("21.0", encoded)

        second = run_two_round_scenario()
        self.assertEqual(second.publish_times(), self.report.publish_times())
        self.assertEqual(
            [r.outcome.value for r in second.ack_results],
            [r.outcome.value for r in self.report.ack_results],
        )
        self.assertEqual(
            [cp.label for cp in second.checkpoints],
            [cp.label for cp in self.report.checkpoints],
        )


if __name__ == "__main__":
    unittest.main()
