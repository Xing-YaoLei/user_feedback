"""Tests for observer subscription mechanics and removal-event payloads."""

from __future__ import annotations

import unittest

from scenario import build_scenario

from service_catalog import RecordingObserver


class ObserverMechanicsTests(unittest.TestCase):
    def test_object_observer_and_callable_observer_both_work(self) -> None:
        s = build_scenario(with_observer=False)
        object_observer = RecordingObserver()
        received: list[str] = []

        class CallbackAdapter:
            def on_instances_removed(self, event):
                received.extend(i.instance_id for i in event.identities)

        s.catalog.add_observer(object_observer)
        s.catalog.add_observer(CallbackAdapter())
        s.catalog.add_observer(lambda event: received.append(f"cb:{len(event)}"))

        event = s.catalog.revoke_delegation(s.middle)
        self.assertEqual(len(event), 2)

        self.assertEqual(
            [i.instance_id for i in object_observer.identities],
            ["reg-oncall", "reg-worker"],
        )
        self.assertIn("reg-oncall", received)
        self.assertIn("reg-worker", received)
        self.assertIn("cb:2", received)

    def test_unsubscribe_stops_delivery(self) -> None:
        s = build_scenario(with_observer=False)
        observer = RecordingObserver()
        handle = s.catalog.add_observer(observer)
        self.assertTrue(s.catalog.remove_observer(handle))

        s.catalog.revoke_delegation(s.middle)
        self.assertEqual(observer.events, [])

    def test_callable_unsubscribe_by_callback(self) -> None:
        s = build_scenario(with_observer=False)
        calls: list[int] = []

        def callback(event) -> None:
            calls.append(len(event))

        s.catalog.add_observer(callback)
        self.assertTrue(s.catalog.remove_observer(callback))
        s.catalog.revoke_delegation(s.middle)
        self.assertEqual(calls, [])

    def test_bad_observer_rejected(self) -> None:
        s = build_scenario(with_observer=False)
        with self.assertRaises(TypeError):
            s.catalog.add_observer(12345)  # type: ignore[arg-type]

    def test_event_serialization_contains_identities(self) -> None:
        s = build_scenario()
        event = s.catalog.revoke_delegation(s.middle)
        payload = event.as_dict()
        self.assertEqual(payload["reason"], "delegation_revoked")
        self.assertEqual(payload["source_id"], s.middle.id)
        ids = {item["identity"]["instance_id"] for item in payload["removals"]}
        self.assertEqual(ids, {"reg-oncall", "reg-worker"})
        first = payload["removals"][0]["identity"]
        self.assertEqual(first["service_name"], "refund-service")
        self.assertEqual(first["prefix"], "pay.refund.")
        self.assertTrue(first["endpoint"].startswith("https://"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
