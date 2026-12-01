"""Tests for middle-layer revocation cascade and same-name survival."""

from __future__ import annotations

import unittest

from scenario import build_scenario

from service_catalog import (
    DelegationNotFound,
    GrantStatus,
    RegistrationStatus,
    RemovalReason,
)


class RevocationCascadeTests(unittest.TestCase):
    def setUp(self) -> None:
        self.s = build_scenario()
        self.cat = self.s.catalog

    def test_revoke_middle_removes_subtree_instances_with_exact_identities(self) -> None:
        event = self.cat.revoke_delegation(self.s.middle)

        # Exactly the two instances bound to the middle node and its descendant.
        self.assertEqual(
            [item.instance_id for item in event.identities],
            ["reg-oncall", "reg-worker"],
        )
        expected = [self.s.oncall.identity(), self.s.worker.identity()]
        self.assertEqual(list(event.identities), expected)
        self.assertEqual(event.reason, RemovalReason.DELEGATION_REVOKED.value)
        self.assertEqual(event.source_id, self.s.middle.id)
        self.assertEqual(len(event), 2)

        # The event carries full removal records with reason / timestamp / source.
        records = list(event.removals)
        self.assertEqual({r.reason for r in records}, {"delegation_revoked"})
        self.assertEqual({r.source_id for r in records}, {self.s.middle.id})
        self.assertEqual(
            {r.removed_at for r in records}, {self.s.clock.now()}
        )

    def test_cascade_marks_delegation_nodes_and_registrations(self) -> None:
        self.cat.revoke_delegation(self.s.middle)

        middle = self.cat.get_delegation(self.s.middle.id)
        leaf = self.cat.get_delegation(self.s.leaf.id)
        root = self.cat.get_delegation(self.s.root.id)
        self.assertEqual(middle.status, GrantStatus.REVOKED)
        self.assertEqual(middle.revoke_reason, "delegation_revoked")
        self.assertEqual(leaf.status, GrantStatus.REVOKED)
        self.assertTrue(leaf.revoke_reason.startswith("cascade_revoked_by:"))
        # Ancestor layer stays alive.
        self.assertEqual(root.status, GrantStatus.ACTIVE)

        oncall = self.cat.get_registration("reg-oncall")
        worker = self.cat.get_registration("reg-worker")
        direct = self.cat.get_registration("reg-direct")
        self.assertEqual(oncall.status, RegistrationStatus.REMOVED)
        self.assertEqual(worker.status, RegistrationStatus.REMOVED)
        self.assertEqual(oncall.removal_reason, "delegation_revoked")
        self.assertEqual(oncall.removal_source_id, self.s.middle.id)
        self.assertEqual(direct.status, RegistrationStatus.ACTIVE)

    def test_superior_direct_same_name_service_still_discoverable(self) -> None:
        self.cat.revoke_delegation(self.s.middle)

        same_name = self.cat.discover(service_name="refund-service")
        self.assertEqual([ep.instance_id for ep in same_name], ["reg-direct"])
        self.assertEqual(
            same_name[0].endpoint, "https://team-refund.example.internal:8080"
        )
        self.assertEqual(same_name[0].authorization_id, self.s.root.id)

        # Prefix-scoped query under the revoked middle scope still returns the
        # superior's directly-registered instance with the same prefix/name.
        by_prefix = self.cat.discover(prefix="pay.refund.")
        self.assertEqual([ep.instance_id for ep in by_prefix], ["reg-direct"])

        # Everything under the revoked branch is gone from the catalog view.
        self.assertEqual([ep.instance_id for ep in self.cat.discover()], ["reg-direct"])
        self.assertEqual(self.cat.discover(service_name="retry-worker"), [])
        # Longest-prefix routing falls back to the surviving broader prefix
        # registered directly by the superior (pay.refund. covers the retry key).
        self.assertEqual(
            [ep.instance_id for ep in self.cat.route("pay.refund.retry.x")],
            ["reg-direct"],
        )

    def test_observer_received_only_actual_removed_identities(self) -> None:
        self.cat.revoke_delegation(self.s.middle)

        self.assertEqual(len(self.s.observer.events), 1)
        observed = self.s.observer.events[0]
        self.assertEqual(
            sorted(i.instance_id for i in self.s.observer.identities),
            ["reg-oncall", "reg-worker"],
        )
        # The surviving direct instance must never appear in a removal event.
        observed_ids = {i.instance_id for i in observed.identities}
        self.assertNotIn("reg-direct", observed_ids)
        # Catalog event log mirrors the published event.
        self.assertEqual(len(self.cat.removal_events), 1)
        self.assertEqual(self.cat.removal_events[0].event_id, observed.event_id)

    def test_revoking_already_revoked_node_is_idempotent(self) -> None:
        first = self.cat.revoke_delegation(self.s.middle)
        self.assertEqual(len(first), 2)

        second = self.cat.revoke_delegation(self.s.middle)
        self.assertEqual(len(second), 0)
        # No duplicate observer notification and no duplicate state transition.
        self.assertEqual(len(self.s.observer.events), 1)
        self.assertEqual(len(self.s.observer.identities), 2)
        self.assertEqual(
            self.cat.get_registration("reg-oncall").status, RegistrationStatus.REMOVED
        )

    def test_revoke_root_removes_entire_chain_including_direct(self) -> None:
        event = self.cat.revoke_delegation(self.s.root)
        self.assertEqual(
            [i.instance_id for i in event.identities],
            ["reg-direct", "reg-oncall", "reg-worker"],
        )
        self.assertEqual(self.cat.discover(), [])
        self.assertEqual(len(self.s.observer.events), 1)

    def test_revoke_single_registration(self) -> None:
        event = self.cat.revoke_registration("reg-direct")
        self.assertEqual([i.instance_id for i in event.identities], ["reg-direct"])
        self.assertEqual(event.reason, RemovalReason.REGISTRATION_REVOKED.value)
        self.assertEqual(
            [ep.instance_id for ep in self.cat.discover(service_name="refund-service")],
            ["reg-oncall"],
        )
        # Other branch untouched.
        self.assertEqual(
            [ep.instance_id for ep in self.cat.discover(service_name="retry-worker")],
            ["reg-worker"],
        )

    def test_revoke_unknown_delegation_raises(self) -> None:
        with self.assertRaises(DelegationNotFound):
            self.cat.revoke_delegation("delegation-nope")


if __name__ == "__main__":
    unittest.main(verbosity=2)
