"""End-to-end scenario from the task statement.

A diagnostic consumer subscribes to the bus with 20 seats per window.  Alarms
and security events are rare and must always keep at least one seat; everything
else competes for whatever is left.
"""

from __future__ import annotations

import random
import unittest
from datetime import timedelta

from support import T0, WorkspaceTestCase, event, make_subscription

from bus_sampling import CollectingSubscriber, InMemoryBus, ManualClock


def diagnostic_mix(count: int = 500, seed: int = 3) -> list:
    """A minute of bus traffic: mostly noise, a handful of rare alarms."""
    rng = random.Random(seed)
    events = []
    for index in range(count):
        roll = rng.random()
        if roll < 0.02:
            category, identity = "alarm", f"node-{index % 3}"
        elif roll < 0.05:
            category, identity = "security", f"node-{index % 3}"
        elif roll < 0.30:
            category, identity = "disk", f"node-{index % 8}"
        else:
            category, identity = "network", f"node-{index % 8}"
        events.append(
            event(
                f"{category}-{index:04d}",
                category,
                identity=identity,
                payload={"at": index},
            )
        )
    return events


class TaskScenarioTests(WorkspaceTestCase):
    def build(self, events, batch_split):
        subscription = make_subscription(
            total_seats=20,
            reserved={"alarm": 2, "security": 2},
            seed="minute-seed",
        )
        subscriber = CollectingSubscriber()
        subscription.set_consumer(subscriber)
        bus = InMemoryBus(subscription)
        for batch in batch_split(events):
            for item in batch:
                bus.send("minute-1", item)
            bus.flush("minute-1")
        delivery = bus.seal("minute-1")
        return delivery, subscriber, subscription

    def test_minute_is_capped_at_twenty_samples(self):
        delivery, _, _ = self.build(diagnostic_mix(), lambda events: [events])
        self.assertEqual(len(delivery.samples), 20)

    def test_every_rare_category_present_is_represented(self):
        delivery, _, _ = self.build(diagnostic_mix(), lambda events: [events])
        categories = {sample.category for sample in delivery.samples}
        self.assertIn("alarm", categories)
        self.assertIn("security", categories)

    def test_rare_category_gets_a_seat_even_from_a_single_lone_event(self):
        # Flood the window with everything *but* alarms, then one alarm shows up
        # near the bottom of the ranking.
        events = [item for item in diagnostic_mix(count=300) if item.category != "alarm"]
        events.append(event("alarm-solo", "alarm", identity="node-9"))
        delivery, _, _ = self.build(events, lambda items: [items])
        self.assertIn("alarm-solo", delivery.event_ids)
        solo = next(s for s in delivery.samples if s.event_id == "alarm-solo")
        self.assertEqual(solo.seat.value, "reserved")

    def test_reserved_seats_are_not_limited_to_one_per_category(self):
        events = diagnostic_mix(count=300)
        for index in range(5):
            events.append(event(f"alarm-extra-{index}", "alarm"))
        delivery, _, _ = self.build(events, lambda items: [items])
        alarms = [s for s in delivery.samples if s.category == "alarm"]
        self.assertEqual(len(alarms), 2)  # the reservation, not more
        self.assertTrue(all(s.seat.value == "reserved" for s in alarms))

    def test_same_minute_in_a_different_order_yields_the_same_list(self):
        events = diagnostic_mix()

        def one_by_one(items):
            return [[item] for item in items]

        def chunks(items):
            return [items[start : start + 37] for start in range(0, len(items), 37)]

        def shuffled_chunks(items):
            rng = random.Random(42)
            shuffled = list(items)
            rng.shuffle(shuffled)
            return [shuffled[start : start + 11] for start in range(0, len(shuffled), 11)]

        reference, _, _ = self.build(events, one_by_one)
        chunked, _, _ = self.build(events, chunks)
        shuffled, _, _ = self.build(events, shuffled_chunks)
        self.assertEqual(chunked.samples, reference.samples)
        self.assertEqual(shuffled.samples, reference.samples)

    def test_subscriber_continues_consuming_after_the_seal(self):
        events = diagnostic_mix(count=200)
        delivery, subscriber, _ = self.build(events, lambda items: [items])
        self.assertEqual(len(subscriber.consumed), 20)
        self.assertEqual(subscriber.consumed_ids, delivery.event_ids)
        self.assertEqual(len(subscriber.deliveries), 1)

    def test_duplicate_reports_do_not_eat_a_second_seat(self):
        events = diagnostic_mix(count=200)
        noisy = events + events[:50]  # the bus redelivers a batch
        reference, _, _ = self.build(events, lambda items: [items])
        with_dupes, _, _ = self.build(noisy, lambda items: [items])
        self.assertEqual(with_dupes.samples, reference.samples)

    def test_window_records_but_does_not_buffer_the_body(self):
        events = diagnostic_mix(count=300)
        _, _, subscription = self.build(events, lambda items: [items])
        stats = subscription.stats("minute-1")
        self.assertEqual(stats.distinct_events, len(events))
        self.assertLessEqual(stats.retained_payloads, 20)
        self.assertTrue(stats.sealed)


class ClockTests(unittest.TestCase):
    def test_manual_clock_can_mark_per_minute_windows(self):
        clock = ManualClock(T0)
        subscription = make_subscription(total_seats=2, clock=clock)
        subscription.report("minute-0", event("a", "noise"))
        clock.advance(seconds=60)
        subscription.report("minute-1", event("b", "noise"))

        subscription.seal_window("minute-0")  # minute 0 closes at T0 + 60s
        clock.advance(seconds=60)
        subscription.seal_window("minute-1")  # minute 1 closes at T0 + 120s

        first, second = subscription.deliveries()
        self.assertEqual(first.window_id, "minute-0")
        self.assertEqual(second.window_id, "minute-1")
        self.assertEqual(first.sealed_at, T0 + timedelta(seconds=60))
        self.assertEqual(second.sealed_at, T0 + timedelta(seconds=120))


if __name__ == "__main__":
    unittest.main()
