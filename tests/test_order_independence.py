"""Order independence: the core promise of the module.

Two runs of the same window that differ only in batch sizes and arrival order
must produce the same delivered list.  The property is checked with a seeded
pseudo-random generator so failures are reproducible.
"""

from __future__ import annotations

import random
import unittest

from support import T0, event, make_window

from bus_sampling import ManualClock, SamplingWindow, SubscriptionConfig


def build_events(count: int = 60, mix_seed: int = 11) -> list:
    rng = random.Random(mix_seed)
    categories = ["alarm", "security", "disk", "network"]
    weights = [2, 3, 15, 20]
    events = []
    for index in range(count):
        category = rng.choices(categories, weights=weights, k=1)[0]
        events.append(
            event(
                f"{category}-{index:03d}",
                category,
                identity=f"src-{index % 5}",
                payload={"i": index},
            )
        )
    # A few honest duplicates, as a real bus would redeliver.
    for original in rng.sample(events, 5):
        events.append(event(original.event_id, original.category, original.identity))
    return events


def split(events: list, rng: random.Random, max_batch: int) -> list[list]:
    batches, index = [], 0
    while index < len(events):
        size = rng.randint(1, max_batch)
        batches.append(events[index : index + size])
        index += size
    return batches


def run_window(events, batches, *, seed="order-seed", reserved=None, total=20):
    clock = ManualClock(T0)
    window = SamplingWindow(
        SubscriptionConfig(
            total_seats=total, reserved=reserved or {"alarm": 3, "security": 2}, seed=seed
        ),
        window_id="w",
        clock=clock,
    )
    for batch in batches:
        for item in batch:
            window.report(item)
        clock.advance(seconds=1)
    return window.seal()


class ArrivalOrderTests(unittest.TestCase):
    def test_batches_in_reverse_order_produce_the_same_delivery(self):
        events = build_events()
        forward = run_window(events, split(events, random.Random(1), 7))
        backward = run_window(
            list(reversed(events)), split(list(reversed(events)), random.Random(2), 5)
        )
        self.assertEqual(forward.samples, backward.samples)

    def test_random_batch_splits_agree_across_many_schedules(self):
        events = build_events()
        reference = run_window(events, [events])
        for schedule in range(8):
            rng = random.Random(100 + schedule)
            shuffled = events[:]
            rng.shuffle(shuffled)
            batches = split(shuffled, rng, max_batch=4 + schedule * 3)
            with self.subTest(schedule=schedule):
                delivery = run_window(shuffled, batches)
                self.assertEqual(delivery.samples, reference.samples)
                self.assertEqual(delivery.event_ids, reference.event_ids)

    def test_delivery_is_sorted_by_rank_key_regardless_of_arrival(self):
        events = build_events()
        delivery = run_window(events, split(events, random.Random(9), 3))
        keys = [sample.rank_key for sample in delivery.samples]
        self.assertEqual(keys, sorted(keys))

    def test_duplicates_do_not_change_the_outcome(self):
        events = build_events()
        clean = [e for e in events]
        deduped = []
        seen = set()
        for item in clean:
            if item.event_id in seen:
                continue
            seen.add(item.event_id)
            deduped.append(item)

        with_dupes = run_window(clean, [clean])
        without = run_window(deduped, [deduped])
        self.assertEqual(with_dupes.samples, without.samples)

    def test_same_window_reopened_under_a_subscription_replays_identically(self):
        from support import make_subscription

        events = build_events(count=30)
        first = make_subscription(total_seats=8, reserved={"alarm": 2}, seed="s")
        second = make_subscription(total_seats=8, reserved={"alarm": 2}, seed="s")

        for item in events:
            first.report("m", item)
        for item in reversed(events):
            second.report("m", item)

        self.assertEqual(
            first.seal_window("m").samples, second.seal_window("m").samples
        )


if __name__ == "__main__":
    unittest.main()
