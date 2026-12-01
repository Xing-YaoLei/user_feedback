"""Memory behaviour: the window never caches the whole window body."""

from __future__ import annotations

import unittest

from support import event, make_window


class PayloadRetentionTests(unittest.TestCase):
    def test_payloads_are_only_kept_for_seat_holders(self):
        window = make_window(total_seats=3, reserved={"alarm": 1})
        for index in range(100):
            window.report(event(f"noise-{index:03d}", "noise", payload={"x": index}))
        window.report(event("alarm-1", "alarm", payload={"alert": True}))

        stats = window.stats()
        self.assertEqual(stats.distinct_events, 101)
        self.assertEqual(stats.selected_samples, 3)
        self.assertLessEqual(stats.retained_payloads, 3)
        self.assertEqual(stats.retained_payloads, 3)

    def test_losing_a_seat_releases_the_payload(self):
        window = make_window(total_seats=1)
        window.report(event("first", "alarm", payload="A"))
        self.assertEqual(window.stats().retained_payloads, 1)
        # Flood with better-ranked events until "first" is displaced.
        for index in range(50):
            window.report(event(f"e-{index:03d}", "alarm", payload="B"))
        delivery = window.seal()
        # Only a sample-sized payload set survived, not the 51 bodies.
        self.assertEqual(window.stats().retained_payloads, 1)
        self.assertEqual(len(delivery.samples), 1)

    def test_seal_returns_exactly_the_retained_payloads(self):
        window = make_window(total_seats=2)
        window.report(event("a", "alarm", payload={"n": "a"}))
        window.report(event("b", "alarm", payload={"n": "b"}))
        window.report(event("c", "alarm", payload={"n": "c"}))
        delivery = window.seal()
        delivered = {s.event_id: s.payload for s in delivery.samples}
        self.assertEqual(len(delivered), 2)
        for event_id, payload in delivered.items():
            self.assertEqual(payload, {"n": event_id})

    def test_payload_is_never_required(self):
        window = make_window(total_seats=1)
        window.report(event("a", "alarm"))
        delivery = window.seal()
        self.assertIsNone(delivery.samples[0].payload)

    def test_state_per_event_is_bounded(self):
        window = make_window(total_seats=5)
        window.report(event("a", "alarm", payload="payload" * 10_000))
        stats = window.stats()
        self.assertEqual(stats.retained_payloads, 1)
        # 1 retained payload even though the object is large.
        self.assertEqual(stats.distinct_events, 1)


if __name__ == "__main__":
    unittest.main()
