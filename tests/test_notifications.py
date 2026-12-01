"""Subscribers observe the *final* membership of the alias they watch."""

from __future__ import annotations

import unittest

from service_directory import ServiceDirectory

from helpers import Recorder, a, i


class FinalMembershipNotificationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = ServiceDirectory(
            {
                "shared": [i("shared-1")],
                "left": [a("shared"), i("left-1")],
                "right": [a("shared"), i("right-1")],
                "frontend": [a("left"), a("right")],
            }
        )
        self.frontend_events = Recorder()
        self.left_events = Recorder()
        self.right_events = Recorder()
        self.shared_events = Recorder()
        self.directory.watch("frontend", self.frontend_events)
        self.directory.watch("left", self.left_events)
        self.directory.watch("right", self.right_events)
        self.directory.watch("shared", self.shared_events)

    def test_adding_an_instance_deep_down_notifies_only_affected_aliases(self):
        events = self.directory.set_references("shared", [i("shared-1"), i("shared-2")])
        self.assertEqual(set(events), {"shared", "left", "right", "frontend"})
        self.assertEqual(self.shared_events.additions, ["shared-2"])
        self.assertEqual(self.left_events.additions, ["shared-2"])
        self.assertEqual(self.right_events.additions, ["shared-2"])
        self.assertEqual(self.frontend_events.additions, ["shared-2"])
        self.assertEqual(self.frontend_events.removals, [])

    def test_instance_only_reachable_from_one_branch_notifies_that_branch(self):
        events = self.directory.set_references("left", [a("shared"), i("left-2")])
        self.assertNotIn("right", events)
        self.assertEqual(self.left_events.additions, ["left-2"])
        self.assertEqual(self.frontend_events.additions, ["left-2"])

    def test_event_payload_describes_final_membership(self):
        events = self.directory.set_references("shared", [i("shared-3")])
        event = events["frontend"]
        self.assertEqual(list(event.added.identities), ["shared-3"])
        self.assertEqual(list(event.removed.identities), ["shared-1"])
        self.assertEqual(
            list(event.members.identities), ["shared-3", "left-1", "right-1"]
        )
        self.assertEqual(
            list(event.previous.identities), ["shared-1", "left-1", "right-1"]
        )

    def test_callback_sees_committed_graph_when_invoked(self):
        seen = []

        def observe(event):
            seen.append(self.directory.identities(event.alias))

        token = self.directory.watch("frontend", observe)
        self.directory.set_references("shared", [i("shared-2")])
        self.assertEqual(seen, [("shared-2", "left-1", "right-1")])
        self.directory.unsubscribe(token)

    def test_watching_unknown_alias_raises(self):
        with self.assertRaises(Exception):
            self.directory.watch("ghost", lambda event: None)

    def test_unsubscribe_stops_notifications(self):
        callback_calls = []
        token = self.directory.watch("left", callback_calls.append)
        self.directory.set_references("shared", [i("shared-9")])
        self.assertEqual(len(callback_calls), 1)
        self.directory.unsubscribe(token)
        self.directory.set_references("shared", [i("shared-10")])
        self.assertEqual(len(callback_calls), 1)

    def test_a_failing_callback_does_not_block_other_subscribers(self):
        order = []

        def broken(event):
            order.append("broken")
            raise RuntimeError("subscriber bug")

        token_broken = self.directory.watch("frontend", broken)
        token_ok = self.directory.watch("frontend", lambda event: order.append("ok"))
        self.directory.set_references("shared", [i("shared-11")])
        self.assertEqual(order, ["broken", "ok"])
        self.assertEqual(len(self.directory.callback_errors), 1)
        self.assertEqual(
            self.directory.identities("frontend"), ("shared-11", "left-1", "right-1")
        )
        self.directory.unsubscribe(token_broken)
        self.directory.unsubscribe(token_ok)

    def test_plain_subscription_queues_events(self):
        token = self.directory.subscribe("frontend")
        self.directory.set_references("shared", [i("shared-12")])
        self.directory.set_references("shared", [i("shared-13")])
        drained = self.directory.pop_events(token)
        self.assertEqual(len(drained), 2)
        self.assertEqual(self.directory.pop_events(token), ())
        self.directory.unsubscribe(token)

    def test_no_event_when_membership_is_unchanged(self):
        records = []
        self.directory.watch("frontend", records.append)
        self.directory.set_aliases(
            {
                "shared": [i("shared-1")],
                "left": [i("left-1"), a("shared")],  # reordered references
                "right": [a("shared"), i("right-1")],
                "frontend": [a("right"), a("left")],  # reordered references
                "unrelated": [i("unrelated-1")],
            }
        )
        self.assertEqual(records, [])


if __name__ == "__main__":
    unittest.main()
