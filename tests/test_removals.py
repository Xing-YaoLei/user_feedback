"""Removal semantics: only instances that lost their last path are removed."""

from __future__ import annotations

import unittest

from service_directory import ServiceDirectory

from helpers import Recorder, a, i, ids


class LastPathRemovalTests(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = ServiceDirectory(
            {
                "leaves": [i("leaf-1"), i("leaf-2")],
                "branch-a": [a("leaves"), i("a-only")],
                "branch-b": [a("leaves"), i("b-only")],
                "middle": [a("branch-a"), a("branch-b")],
                "top": [a("middle"), i("top-only")],
            }
        )
        self.top_events = Recorder()
        self.middle_events = Recorder()
        self.directory.watch("top", self.top_events)
        self.directory.watch("middle", self.middle_events)

    def test_removing_one_reference_keeps_shared_instances(self):
        events = self.directory.remove_reference("middle", a("branch-a"))
        self.assertIn("top", events)
        self.assertIn("middle", events)
        self.assertEqual(self.top_events.removals, ["a-only"])
        self.assertEqual(self.top_events.additions, [])
        self.assertNotIn("leaf-1", self.top_events.removals)
        self.assertNotIn("leaf-2", self.top_events.removals)
        self.assertNotIn("b-only", self.top_events.removals)

    def test_shared_instances_survive_one_level_above_the_edit(self):
        self.directory.remove_reference("middle", a("branch-a"))
        self.assertEqual(
            ids(self.directory.resolve("top")),
            ["leaf-1", "leaf-2", "b-only", "top-only"],
        )
        self.assertEqual(
            ids(self.directory.resolve("middle")),
            ["leaf-1", "leaf-2", "b-only"],
        )

    def test_instances_become_removed_only_when_the_last_path_disappears(self):
        self.directory.remove_reference("middle", a("branch-a"))
        self.assertEqual(self.top_events.removals, ["a-only"])

        events = self.directory.remove_reference("middle", a("branch-b"))
        self.assertEqual(self.top_events.removals, ["a-only", "leaf-1", "leaf-2", "b-only"])
        self.assertEqual(ids(self.directory.resolve("top")), ["top-only"])
        self.assertIn("middle", events)

    def test_many_affected_upper_aliases_but_one_instance_notification(self):
        deep = ServiceDirectory(
            {
                "leaf": [i("leaf-1")],
                "mid": [a("leaf")],
                "upper-1": [a("mid"), i("u1")],
                "upper-2": [a("mid"), i("u2")],
                "root": [a("upper-1"), a("upper-2")],
            }
        )
        root_events = Recorder()
        deep.watch("root", root_events)
        events = deep.remove_reference("leaf", i("leaf-1"))
        self.assertEqual(set(events), {"leaf", "mid", "upper-1", "upper-2", "root"})
        self.assertEqual(root_events.removals, ["leaf-1"])
        self.assertEqual(root_events.events[0].added.identities, ())

    def test_removing_reference_that_does_not_exist_raises(self):
        with self.assertRaises(Exception):
            self.directory.remove_reference("middle", a("ghost"))

    def test_removing_a_whole_alias_notifies_its_subscribers_once(self):
        deep = ServiceDirectory(
            {
                "shared": [i("shared-1")],
                "branch-a": [a("shared"), i("a-only")],
                "branch-b": [a("shared"), i("b-only")],
                "top": [a("branch-a"), a("branch-b")],
            }
        )
        top_events = Recorder()
        alias_events = Recorder()
        deep.watch("top", top_events)
        deep.watch("branch-b", alias_events)
        deep.remove_alias("branch-b")
        self.assertEqual(
            list(alias_events.events[0].removed.identities),
            ["shared-1", "b-only"],
        )
        self.assertEqual(top_events.removals, ["b-only"])
        self.assertEqual(ids(deep.resolve("top")), ["shared-1", "a-only"])

    def test_removing_last_path_in_a_diamond_notifies_once(self):
        diamond = ServiceDirectory(
            {
                "leaf": [i("x")],
                "mid": [a("leaf")],
                "u1": [a("mid"), i("a")],
                "u2": [a("mid"), i("a")],
                "root": [a("u1"), a("u2")],
            }
        )
        root_events = Recorder()
        diamond.watch("root", root_events)
        self.assertEqual(ids(diamond.resolve("root")), ["x", "a"])
        events = diamond.remove_reference("leaf", i("x"))
        self.assertEqual(set(events), {"leaf", "mid", "u1", "u2", "root"})
        self.assertEqual(root_events.removals, ["x"])
        self.assertEqual(root_events.events[0].added.identities, ())

    def test_removing_duplicate_reference_only_counts_once(self):
        directory = ServiceDirectory(
            {
                "leaf": [i("leaf-1")],
                "top": [a("leaf"), a("leaf"), i("shared")],
            }
        )
        events = directory.remove_reference("top", a("leaf"), first_only=True)
        self.assertEqual(directory.identities("top"), ("leaf-1", "shared"))
        self.assertEqual(events, {})
        events = directory.remove_reference("top", a("leaf"), first_only=True)
        self.assertEqual(directory.identities("top"), ("shared",))
        self.assertEqual(list(events["top"].removed.identities), ["leaf-1"])


if __name__ == "__main__":
    unittest.main()
