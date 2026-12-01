"""Tests for delegation-chain scope enforcement and endpoint discovery."""

from __future__ import annotations

import unittest
from datetime import datetime, timezone

from scenario import (
    NOW,
    T0,
    MIDDLE_END as T_MIDDLE_END,
    ROOT_END as T_ROOT_END,
    build_scenario,
)

from service_catalog import (
    FakeClock,
    InvalidInterval,
    PrefixOutOfScope,
    ServiceCatalog,
    ValidityOutOfScope,
)

UTC = timezone.utc


class ChainHappyPathTests(unittest.TestCase):
    def setUp(self) -> None:
        self.s = build_scenario()
        self.cat = self.s.catalog

    def test_chain_shape_and_ids(self) -> None:
        self.assertIsNone(self.s.root.parent_id)
        self.assertEqual(self.s.root.delegator, "catalog-root")
        self.assertEqual(self.s.root.delegatee, "payments-team")
        self.assertEqual(self.s.root.depth, 0)

        self.assertEqual(self.s.middle.parent_id, self.s.root.id)
        self.assertEqual(self.s.middle.delegator, "payments-team")
        self.assertEqual(self.s.middle.delegatee, "pay-oncall")
        self.assertEqual(self.s.middle.depth, 1)

        self.assertEqual(self.s.leaf.parent_id, self.s.middle.id)
        self.assertEqual(self.s.leaf.delegator, "pay-oncall")
        self.assertEqual(self.s.leaf.delegatee, "retry-squad")
        self.assertEqual(self.s.leaf.depth, 2)

        # Registrations are bound to the exact delegation instance.
        self.assertEqual(self.s.oncall.authorization_id, self.s.middle.id)
        self.assertEqual(self.s.worker.authorization_id, self.s.leaf.id)
        self.assertEqual(self.s.direct.authorization_id, self.s.root.id)
        self.assertEqual(self.s.oncall.owner, "pay-oncall")

    def test_discover_by_service_name(self) -> None:
        same_name = self.cat.discover(service_name="refund-service")
        self.assertEqual(
            sorted(ep.instance_id for ep in same_name),
            ["reg-direct", "reg-oncall"],
        )
        self.assertEqual(
            {ep.endpoint for ep in same_name},
            {
                "https://team-refund.example.internal:8080",
                "https://oncall-refund.example.internal:8443",
            },
        )
        worker = self.cat.discover(service_name="retry-worker")
        self.assertEqual([ep.instance_id for ep in worker], ["reg-worker"])

    def test_discover_by_prefix_subtree(self) -> None:
        under_refund = self.cat.discover(prefix="pay.refund.")
        self.assertEqual(
            sorted(ep.instance_id for ep in under_refund),
            ["reg-direct", "reg-oncall", "reg-worker"],
        )
        under_pay = self.cat.discover(prefix="pay.")
        self.assertEqual(
            sorted(ep.instance_id for ep in under_pay),
            ["reg-direct", "reg-oncall", "reg-worker"],
        )
        # Segment boundary: "payment" must not match anything under "pay.".
        self.assertEqual(self.cat.discover(prefix="payment."), [])

    def test_discover_all_is_deterministic_sorted(self) -> None:
        endpoints = self.cat.discover()
        self.assertEqual(
            [ep.instance_id for ep in endpoints],
            ["reg-direct", "reg-oncall", "reg-worker"],  # sorted by service/prefix/id
        )

    def test_endpoint_identity_matches_registration(self) -> None:
        ep = self.cat.discover(service_name="retry-worker")[0]
        self.assertEqual(ep.identity(), self.s.worker.identity())
        self.assertEqual(ep.as_dict()["endpoint"], self.s.worker.endpoint)

    def test_route_longest_prefix_match(self) -> None:
        # Key inside the narrowest registered prefix -> only the worker wins.
        winners = self.cat.route("pay.refund.retry.queue.1")
        self.assertEqual([ep.instance_id for ep in winners], ["reg-worker"])

        # Key exactly at refund scope -> the two pay.refund. registrations tie.
        winners = self.cat.route("pay.refund.")
        self.assertEqual(
            sorted(ep.instance_id for ep in winners), ["reg-direct", "reg-oncall"]
        )

        # Key outside every registered prefix -> no route.
        self.assertEqual(self.cat.route("billing.invoice."), [])


class ChainScopeViolationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.cat = ServiceCatalog(clock=FakeClock(NOW))
        self.root = self.cat.assign_prefix(
            "team-a", "pay.", valid_from=T0, valid_until=T_ROOT_END
        )

    def test_delegate_prefix_outside_root_rejected(self) -> None:
        with self.assertRaises(PrefixOutOfScope) as ctx:
            self.cat.delegate(self.root, "group-x", "billing.")
        self.assertEqual(ctx.exception.requested_prefix, "billing.")
        self.assertEqual(ctx.exception.allowed_prefix, "pay.")

    def test_segment_boundary_trap_rejected(self) -> None:
        # "payments" is a sibling segment, not a child of "pay".
        with self.assertRaises(PrefixOutOfScope):
            self.cat.delegate(self.root, "group-x", "payments.")

    def test_delegate_window_extending_beyond_root_rejected(self) -> None:
        with self.assertRaises(ValidityOutOfScope):
            self.cat.delegate(
                self.root,
                "group-x",
                "pay.refund.",
                valid_from=T0,
                valid_until=datetime(2027, 6, 1, tzinfo=timezone.utc),
            )

    def test_delegate_window_start_before_root_rejected(self) -> None:
        with self.assertRaises(ValidityOutOfScope):
            self.cat.delegate(
                self.root,
                "group-x",
                "pay.refund.",
                valid_from=datetime(2025, 12, 1, tzinfo=timezone.utc),
                valid_until=T_MIDDLE_END,
            )

    def test_valid_narrow_delegation_accepted(self) -> None:
        child = self.cat.delegate(
            self.root,
            "oncall",
            "pay.refund.",
            valid_from=T0,
            valid_until=T_MIDDLE_END,
        )
        self.assertEqual(child.parent_id, self.root.id)

    def test_registration_prefix_outside_chain_rejected(self) -> None:
        middle = self.cat.delegate(
            self.root, "oncall", "pay.refund.", valid_from=T0, valid_until=T_MIDDLE_END
        )
        with self.assertRaises(PrefixOutOfScope):
            self.cat.register(middle, "svc", "https://x", prefix="pay.other.")
        with self.assertRaises(PrefixOutOfScope):
            self.cat.register(middle, "svc", "https://x", prefix="other.")

    def test_registration_window_outside_chain_rejected(self) -> None:
        middle = self.cat.delegate(
            self.root, "oncall", "pay.refund.", valid_from=T0, valid_until=T_MIDDLE_END
        )
        with self.assertRaises(ValidityOutOfScope):
            self.cat.register(
                middle,
                "svc",
                "https://x",
                valid_from=T0,
                valid_until=T_ROOT_END,  # beyond the middle layer
            )

    def test_invalid_interval_rejected_at_any_layer(self) -> None:
        with self.assertRaises(InvalidInterval):
            self.cat.assign_prefix("team-b", "x.", valid_from=T_ROOT_END, valid_until=T0)
        middle = self.cat.delegate(
            self.root, "oncall", "pay.refund.", valid_from=T0, valid_until=T_MIDDLE_END
        )
        with self.assertRaises(InvalidInterval):
            self.cat.register(middle, "svc", "https://x", valid_from=T_MIDDLE_END, valid_until=T0)

    def test_register_under_unknown_delegation(self) -> None:
        from service_catalog import DelegationNotFound

        with self.assertRaises(DelegationNotFound):
            self.cat.register("delegation-does-not-exist", "svc", "https://x")

    def test_empty_service_name_or_endpoint_rejected(self) -> None:
        middle = self.cat.delegate(
            self.root, "oncall", "pay.refund.", valid_from=T0, valid_until=T_MIDDLE_END
        )
        with self.assertRaises(ValueError):
            self.cat.register(middle, "", "https://x")
        with self.assertRaises(ValueError):
            self.cat.register(middle, "svc", "")


if __name__ == "__main__":
    unittest.main(verbosity=2)
