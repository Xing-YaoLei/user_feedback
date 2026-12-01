"""Tests for the re-authorization rule.

When an old group is granted authorization again, the new grant is a fresh
delegation *instance*.  Registrations bound to the revoked old instance must
never reappear automatically; the group has to register them again against the
new instance.
"""

from __future__ import annotations

import unittest
from datetime import datetime, timezone

from scenario import NOW, T0, MIDDLE_END as T_MIDDLE_END, build_scenario

from service_catalog import DelegationRevoked, RegistrationStatus


class ReauthorizationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.s = build_scenario()
        self.cat = self.s.catalog

    def test_new_grant_to_same_group_does_not_revive_old_registrations(self) -> None:
        old_grant = self.s.middle
        old_oncall = self.s.oncall

        self.cat.revoke_delegation(old_grant)
        self.assertEqual(
            [ep.instance_id for ep in self.cat.discover(service_name="refund-service")],
            ["reg-direct"],
        )

        # The same group gets a brand-new authorization with the same scope.
        new_grant = self.cat.delegate(
            self.s.root,
            "pay-oncall",
            "pay.refund.",
            valid_from=NOW,
            valid_until=T_MIDDLE_END,
        )
        self.assertNotEqual(new_grant.id, old_grant.id)
        self.assertEqual(new_grant.delegatee, old_grant.delegatee)
        self.assertEqual(str(new_grant.prefix), str(old_grant.prefix))
        self.assertEqual(new_grant.parent_id, self.s.root.id)
        self.assertEqual(new_grant.status.value, "active")

        # Nothing from the old grant re-enters the catalog by itself.
        live = self.cat.discover(service_name="refund-service")
        self.assertEqual([ep.instance_id for ep in live], ["reg-direct"])
        old_record = self.cat.get_registration(old_oncall.id)
        self.assertEqual(old_record.status, RegistrationStatus.REMOVED)
        self.assertEqual(old_record.authorization_id, old_grant.id)

    def test_registration_under_revoked_old_grant_still_rejected(self) -> None:
        self.cat.revoke_delegation(self.s.middle)
        with self.assertRaises(DelegationRevoked):
            self.cat.register(
                self.s.middle,
                "refund-service",
                "https://zombie.example:8443",
                instance_id="reg-zombie",
            )
        # The rejected registration must not exist at all.
        from service_catalog import RegistrationNotFound

        with self.assertRaises(RegistrationNotFound):
            self.cat.get_registration("reg-zombie")

    def test_group_must_reregister_against_new_grant(self) -> None:
        self.cat.revoke_delegation(self.s.middle)
        new_grant = self.cat.delegate(
            self.s.root,
            "pay-oncall",
            "pay.refund.",
            valid_from=NOW,
            valid_until=T_MIDDLE_END,
        )

        re_registered = self.cat.register(
            new_grant,
            "refund-service",
            "https://oncall-refund-v2.example.internal:8443",
            instance_id="reg-oncall-new",
        )
        self.assertNotEqual(re_registered.id, "reg-oncall")
        self.assertEqual(re_registered.authorization_id, new_grant.id)
        self.assertEqual(re_registered.owner, "pay-oncall")

        endpoints = self.cat.discover(service_name="refund-service")
        self.assertEqual(
            sorted(ep.instance_id for ep in endpoints),
            ["reg-direct", "reg-oncall-new"],
        )
        new_ep = next(ep for ep in endpoints if ep.instance_id == "reg-oncall-new")
        self.assertEqual(new_ep.endpoint, "https://oncall-refund-v2.example.internal:8443")
        self.assertEqual(new_ep.authorization_id, new_grant.id)

        # The old identity remains in the audit store as removed, never live.
        old = self.cat.get_registration("reg-oncall")
        self.assertEqual(old.status, RegistrationStatus.REMOVED)
        self.assertNotIn(
            "reg-oncall", [ep.instance_id for ep in self.cat.discover()]
        )

    def test_new_grant_branch_can_be_revoked_independently(self) -> None:
        self.cat.revoke_delegation(self.s.middle)
        new_grant = self.cat.delegate(
            self.s.root, "pay-oncall", "pay.refund.", valid_from=NOW, valid_until=T_MIDDLE_END
        )
        new_inst = self.cat.register(
            new_grant, "refund-service", "https://v2.example:8443",
            instance_id="reg-oncall-new",
        )

        event = self.cat.revoke_delegation(new_grant)
        self.assertEqual([i.instance_id for i in event.identities], ["reg-oncall-new"])
        # The original superior direct registration is still discoverable.
        self.assertEqual(
            [ep.instance_id for ep in self.cat.discover(service_name="refund-service")],
            ["reg-direct"],
        )
        self.assertEqual(self.cat.get_registration(new_inst.id).status, RegistrationStatus.REMOVED)

    def test_reauthorization_flow_is_deterministic_with_sequential_ids(self) -> None:
        # A fresh catalog with SequentialIdGenerator makes the delegation
        # instance ids explicit and proves the new grant gets a new identity.
        from service_catalog import FakeClock, SequentialIdGenerator, ServiceCatalog

        clock = FakeClock(NOW)
        cat = ServiceCatalog(clock=clock, id_generator=SequentialIdGenerator())
        g0 = cat.assign_prefix("team", "svc.", valid_from=T0, valid_until=T_MIDDLE_END)
        g1 = cat.delegate(g0, "group", "svc.inner.", valid_from=T0, valid_until=T_MIDDLE_END)
        cat.register(g1, "svc", "https://old", instance_id="old-inst")
        cat.revoke_delegation(g1)  # consumes one "event" id, not a delegation id
        g2 = cat.delegate(g0, "group", "svc.inner.", valid_from=T0, valid_until=T_MIDDLE_END)
        self.assertEqual(g0.id, "delegation-0001")
        self.assertEqual(g1.id, "delegation-0002")
        # Per-kind counters: the revocation event uses kind "event", so the
        # next delegation still gets sequence 0003.
        self.assertEqual(g2.id, "delegation-0003")
        cat.register(g2, "svc", "https://new", instance_id="new-inst")
        self.assertEqual(
            [ep.endpoint for ep in cat.discover(service_name="svc")], ["https://new"]
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
