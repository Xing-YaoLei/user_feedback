"""Resolution: transitive references, stable identity merging, determinism."""

from __future__ import annotations

import unittest

from service_directory import (
    AliasRef,
    CycleError,
    Instance,
    InstanceRef,
    MemberList,
    ServiceDirectory,
    UnknownAliasError,
    UnknownReferenceError,
)

from helpers import DirectoryTestCase


class TransitiveResolutionTests(DirectoryTestCase):
    def test_alias_reaches_instances_through_other_aliases(self):
        self.assert_members("orders", ["payments-api-1", "ledger-1", "orders-api-1"])
        self.assert_members("payments", ["payments-api-1", "ledger-1"])
        self.assert_members("ledger", ["ledger-1"])

    def test_members_are_instances_not_just_names(self):
        resolved = self.directory.resolve("ledger")
        self.assertTrue(all(isinstance(item, Instance) for item in resolved))

    def test_alias_orders_references_by_first_encounter(self):
        directory = ServiceDirectory(
            {
                "root": [AliasRef("right"), AliasRef("left")],
                "left": [InstanceRef("l1"), InstanceRef("shared")],
                "right": [InstanceRef("shared"), InstanceRef("r1")],
            }
        )
        self.assertEqual(directory.identities("root"), ("shared", "r1", "l1"))

    def test_query_is_deterministic_across_repeated_builds(self):
        graph = {
            "root": [AliasRef("a"), AliasRef("b")],
            "a": [InstanceRef("x"), InstanceRef("y")],
            "b": [InstanceRef("z"), InstanceRef("x")],
        }
        first = ServiceDirectory(graph).identities("root")
        for _ in range(20):
            self.assertEqual(ServiceDirectory(graph).identities("root"), first)

    def test_unknown_alias_query_raises(self):
        with self.assertRaises(UnknownAliasError):
            self.directory.resolve("nope")
        self.assertFalse(self.directory.has_alias("nope"))


class StableIdentityDeduplicationTests(unittest.TestCase):
    def test_same_instance_via_two_paths_appears_once(self):
        directory = ServiceDirectory(
            {
                "root": [AliasRef("left"), AliasRef("right")],
                "left": [InstanceRef("shared-1"), InstanceRef("left-1")],
                "right": [InstanceRef("shared-1"), InstanceRef("right-1")],
            }
        )
        self.assertEqual(
            directory.identities("root"), ("shared-1", "left-1", "right-1")
        )
        self.assertEqual(
            directory.identities("root").count("shared-1"), 1
        )

    def test_deduplication_uses_identity_not_object_equality(self):
        directory = ServiceDirectory(
            {
                "root": [
                    Instance("api", {"zone": "a"}),
                    InstanceRef("api"),
                ],
                "mirror": [Instance("api", {"zone": "b"})],
            }
        )
        directory.set_references("root", [InstanceRef("api"), AliasRef("mirror")])
        self.assertEqual(directory.identities("root"), ("api",))

    def test_three_level_nesting_with_repeats(self):
        directory = ServiceDirectory(
            {
                "top": [AliasRef("mid-1"), AliasRef("mid-2")],
                "mid-1": [AliasRef("leaf")],
                "mid-2": [AliasRef("leaf"), InstanceRef("mid-2-only")],
                "leaf": [InstanceRef("leaf-1")],
            }
        )
        self.assertEqual(
            directory.identities("top"), ("leaf-1", "mid-2-only")
        )

    def test_member_list_is_a_tuple_of_instances(self):
        directory = ServiceDirectory({"x": [InstanceRef("a"), InstanceRef("b")]})
        members = directory.resolve("x")
        self.assertIsInstance(members, MemberList)
        self.assertIsInstance(members, tuple)
        self.assertEqual(members, tuple(directory.instances()))


class ValidationTests(unittest.TestCase):
    def test_reference_to_undefined_alias_is_rejected_up_front(self):
        with self.assertRaises(UnknownReferenceError) as caught:
            ServiceDirectory({"a": [AliasRef("missing")]})
        self.assertEqual(caught.exception.alias, "a")
        self.assertIn("missing", str(caught.exception))

    def test_cycle_in_initial_graph_is_rejected_with_chain(self):
        with self.assertRaises(CycleError) as caught:
            ServiceDirectory(
                {
                    "a": [AliasRef("b")],
                    "b": [AliasRef("a")],
                }
            )
        self.assertEqual(caught.exception.chain, ("a", "b", "a"))

    def test_bare_strings_are_not_silently_coerced(self):
        with self.assertRaises(TypeError):
            ServiceDirectory({"a": ["b"]})


if __name__ == "__main__":
    unittest.main()
