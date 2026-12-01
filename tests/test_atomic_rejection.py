"""Rejected updates must not disturb the currently committed graph."""

from __future__ import annotations

import unittest

from service_directory import (
    CycleError,
    ServiceDirectory,
    UnknownReferenceError,
)

from helpers import Recorder, a, i, ids


class CycleRejectionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = ServiceDirectory(
            {
                "orders": [i("orders-1"), a("payments")],
                "payments": [i("payments-1"), a("settlement")],
                "settlement": [i("settlement-1")],
            }
        )
        self.recorder = Recorder()
        self.directory.watch("orders", self.recorder)

    def test_cycle_error_names_the_offending_reference_chain(self):
        with self.assertRaises(CycleError) as caught:
            self.directory.set_references("settlement", [a("orders")])
        self.assertEqual(
            caught.exception.chain,
            ("orders", "payments", "settlement", "orders"),
        )
        message = str(caught.exception)
        self.assertIn("orders -> payments -> settlement -> orders", message)

    def test_self_reference_cycle_is_reported(self):
        with self.assertRaises(CycleError) as caught:
            self.directory.set_references("orders", [a("orders")])
        self.assertEqual(caught.exception.chain, ("orders", "orders"))

    def test_query_after_rejected_update_still_uses_old_graph(self):
        with self.assertRaises(CycleError):
            self.directory.set_references("settlement", [a("orders")])
        self.assertEqual(
            self.directory.identities("orders"),
            ("orders-1", "payments-1", "settlement-1"),
        )
        self.assertEqual(self.directory.identities("settlement"), ("settlement-1",))
        self.assertEqual(
            [ref for ref in self.directory.references("settlement")],
            [i("settlement-1")],
        )

    def test_no_notification_is_dispatched_for_a_rejected_update(self):
        with self.assertRaises(CycleError):
            self.directory.set_references("settlement", [a("orders")])
        self.assertEqual(self.recorder.events, [])

    def test_rejected_cycle_in_full_reconfiguration_keeps_old_graph(self):
        with self.assertRaises(CycleError):
            self.directory.set_aliases(
                {
                    "orders": [a("payments")],
                    "payments": [a("settlement")],
                    "settlement": [a("orders")],
                    "extra": [i("extra-1")],
                }
            )
        self.assertFalse(self.directory.has_alias("extra"))
        self.assertEqual(
            self.directory.identities("orders"),
            ("orders-1", "payments-1", "settlement-1"),
        )

    def test_diamond_without_cycle_is_accepted(self):
        events = self.directory.set_aliases(
            {
                "orders": [a("left"), a("right"), i("orders-1")],
                "left": [a("payments")],
                "right": [a("payments")],
                "payments": [i("payments-1"), a("settlement")],
                "settlement": [i("settlement-1")],
            }
        )
        self.assertEqual(
            self.directory.identities("orders"),
            ("orders-1", "payments-1", "settlement-1"),
        )
        # ``orders`` and ``payments`` membership is unchanged (the new paths
        # reach the same instances), so no notification is emitted for them.
        # The newly created ``left`` and ``right`` aliases start empty and
        # gain members, which is a real change.
        self.assertEqual(set(events), {"left", "right"})

    def test_long_chain_does_not_hit_recursion_limits(self):
        chain_length = 2000
        aliases = {
            f"alias-{n}": [a(f"alias-{n + 1}")] for n in range(chain_length)
        }
        aliases[f"alias-{chain_length}"] = [i("leaf-1")]
        directory = ServiceDirectory(aliases)
        self.assertEqual(directory.identities("alias-0"), ("leaf-1",))

        with self.assertRaises(CycleError) as caught:
            directory.set_references("alias-1999", [a("alias-0")])
        self.assertEqual(len(caught.exception.chain), chain_length + 1)


class UnknownReferenceRejectionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = ServiceDirectory(
            {"orders": [i("orders-1")], "frontend": [a("orders")]}
        )
        self.recorder = Recorder()
        self.directory.watch("frontend", self.recorder)

    def test_dangling_alias_reference_is_rejected_and_graph_survives(self):
        with self.assertRaises(UnknownReferenceError):
            self.directory.set_references("orders", [a("ghost")])
        self.assertEqual(self.directory.identities("orders"), ("orders-1",))
        self.assertEqual(self.recorder.events, [])

    def test_deleting_an_alias_still_referenced_is_rejected(self):
        with self.assertRaises(UnknownReferenceError):
            self.directory.remove_alias("orders", cascade=False)
        self.assertTrue(self.directory.has_alias("orders"))
        self.assertEqual(ids(self.directory.resolve("frontend")), ["orders-1"])

    def test_cascading_delete_drops_dangling_references(self):
        directory = ServiceDirectory(
            {
                "orders": [i("orders-1")],
                "frontend": [a("orders"), i("frontend-1")],
            }
        )
        events = directory.remove_alias("orders")
        self.assertEqual(directory.identities("frontend"), ("frontend-1",))
        self.assertEqual(list(events["frontend"].removed.identities), ["orders-1"])


if __name__ == "__main__":
    unittest.main()
