"""A batch update that swaps paths but keeps members must reuse the old list."""

from __future__ import annotations

import unittest

from service_directory import ServiceDirectory

from helpers import Recorder, a, i, ids


class MemberListReuseTests(unittest.TestCase):
    def test_same_members_survive_a_path_swap_batch(self):
        directory = ServiceDirectory(
            {
                "svc": [i("svc-1"), i("svc-2")],
                "left": [a("svc")],
                "right": [a("svc")],
                "frontend": [a("left")],
            }
        )
        before = directory.resolve("frontend")
        events = []
        directory.watch("frontend", events.append)

        result = directory.set_aliases(
            {
                "svc": [i("svc-1"), i("svc-2")],
                "left": [a("svc")],
                "right": [a("svc")],
                "frontend": [a("right")],
            }
        )

        self.assertEqual(events, [])
        self.assertEqual(result, {})
        self.assertIs(directory.resolve("frontend"), before)
        self.assertEqual(ids(directory.resolve("frontend")), ["svc-1", "svc-2"])

    def test_path_swap_plus_reorder_keeps_same_list_object(self):
        directory = ServiceDirectory(
            {
                "svc-1": [i("one")],
                "svc-2": [i("two")],
                "frontend": [a("svc-1"), a("svc-2")],
            }
        )
        before = directory.resolve("frontend")
        directory.set_aliases(
            {
                "svc-1": [i("one"), a("svc-2")],
                "svc-2": [i("two")],
                "frontend": [a("svc-2"), a("svc-1")],
            }
        )
        # ``frontend`` still resolves to the same members; because the
        # published list is only replaced when membership changes, the
        # caller keeps the list it already had, order included.
        self.assertIs(directory.resolve("frontend"), before)
        self.assertEqual(ids(directory.resolve("frontend")), ["one", "two"])

    def test_same_members_but_new_path_keeps_list_identity(self):
        directory = ServiceDirectory(
            {
                "svc": [i("svc-1")],
                "frontend": [a("svc")],
            }
        )
        before = directory.resolve("frontend")
        directory.set_references("frontend", [i("svc-1")])
        self.assertIs(directory.resolve("frontend"), before)
        self.assertEqual(len(before), 1)

    def test_list_identity_breaks_when_membership_really_changes(self):
        directory = ServiceDirectory({"frontend": [i("a")]})
        before = directory.resolve("frontend")
        directory.set_references("frontend", [i("a"), i("b")])
        self.assertIsNot(directory.resolve("frontend"), before)

    def test_untouched_alias_keeps_its_list_object_across_updates(self):
        directory = ServiceDirectory(
            {"a": [i("a1")], "b": [i("b1")]}
        )
        before = directory.resolve("b")
        directory.set_references("a", [i("a2")])
        self.assertIs(directory.resolve("b"), before)

    def test_swapped_branch_still_notifies_branch_with_real_change(self):
        directory = ServiceDirectory(
            {
                "stable": [i("s1")],
                "old-branch": [a("stable"), i("old-1")],
                "new-branch": [a("stable"), i("new-1")],
                "frontend": [a("old-branch")],
            }
        )
        frontend_events = Recorder()
        directory.watch("frontend", frontend_events)
        events = directory.set_aliases(
            {
                "stable": [i("s1")],
                "old-branch": [a("stable"), i("old-1")],
                "new-branch": [a("stable"), i("new-1")],
                "frontend": [a("new-branch")],
            }
        )
        self.assertEqual(list(events["frontend"].added.identities), ["new-1"])
        self.assertEqual(list(events["frontend"].removed.identities), ["old-1"])
        self.assertEqual(
            list(events["frontend"].members.identities), ["s1", "new-1"]
        )


if __name__ == "__main__":
    unittest.main()
