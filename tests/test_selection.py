"""Selection behaviour: reservations, competition and their interaction."""

from __future__ import annotations

import unittest

from support import T0, event, make_window

from bus_sampling import ManualClock, QuotaError, Seat, rank_key


def best_of(pool, count: int, seed="test-seed") -> list[str]:
    """The ``count`` best-ranked names of ``pool`` under ``seed``."""
    return sorted(pool, key=lambda name: (rank_key(seed, name), name))[:count]


def ids_of(category: str, count: int) -> list[str]:
    return [f"{category}-{index:03d}" for index in range(count)]


class ReservationTests(unittest.TestCase):
    def test_rare_category_keeps_a_seat_even_when_common_categories_flood(self):
        window = make_window(total_seats=5, reserved={"alarm": 1})
        for index in range(50):
            window.report(event(f"noise-{index:03d}", "noise"))
        window.report(event("alarm-1", "alarm"))

        delivery = window.seal()
        self.assertEqual(len(delivery.samples), 5)
        self.assertIn("alarm-1", delivery.event_ids)
        alarm = next(s for s in delivery.samples if s.event_id == "alarm-1")
        self.assertIs(alarm.seat, Seat.RESERVED)
        self.assertEqual(delivery.reserved_count, 1)
        self.assertEqual(delivery.competitive_count, 4)

    def test_reserved_seats_go_to_the_best_ranked_events_of_the_category(self):
        window = make_window(total_seats=10, reserved={"alarm": 3})
        for index in range(10):
            window.report(event(f"alarm-{index:03d}", "alarm"))

        delivery = window.seal()
        reserved = [s.event_id for s in delivery.samples if s.seat is Seat.RESERVED]
        self.assertEqual(sorted(reserved), sorted(best_of(ids_of("alarm", 10), 3)))

    def test_unused_reservation_spills_into_the_global_competition(self):
        # Two reservations of two seats each, but only one alarm shows up.
        window = make_window(total_seats=6, reserved={"alarm": 2, "security": 2})
        window.report(event("alarm-1", "alarm"))
        for index in range(20):
            window.report(event(f"noise-{index:03d}", "noise"))

        delivery = window.seal()
        self.assertEqual(len(delivery.samples), 6)
        self.assertIn("alarm-1", delivery.event_ids)
        # The one seat the alarm cannot use is competed for by the noise events.
        self.assertEqual(delivery.reserved_count, 1)
        self.assertEqual(delivery.competitive_count, 5)
        noise_ids = {s.event_id for s in delivery.samples if s.category == "noise"}
        self.assertEqual(len(noise_ids), 5)
        self.assertEqual(noise_ids, set(best_of(ids_of("noise", 20), 5)))

    def test_fully_unfilled_reservations_leave_the_window_short(self):
        window = make_window(total_seats=4, reserved={"alarm": 2})
        window.report(event("noise-1", "noise"))

        delivery = window.seal()
        self.assertEqual(delivery.event_ids, ("noise-1",))
        self.assertEqual(delivery.competitive_count, 1)
        self.assertEqual(delivery.reserved_count, 0)

    def test_empty_reservation_means_no_guarantee(self):
        window = make_window(total_seats=2, reserved={"alarm": 0})
        window.report(event("alarm-1", "alarm"))
        window.report(event("noise-1", "noise"))
        window.report(event("noise-2", "noise"))

        delivery = window.seal()
        self.assertEqual(len(delivery.samples), 2)
        seats = {s.event_id: s.seat for s in delivery.samples}
        for seat in seats.values():
            self.assertIs(seat, Seat.COMPETITIVE)

    def test_reservation_larger_than_total_is_rejected_upfront(self):
        with self.assertRaises(QuotaError):
            make_window(total_seats=2, reserved={"alarm": 3})


class CompetitionTests(unittest.TestCase):
    def test_no_reservations_selects_the_globally_best_ranked_events(self):
        window = make_window(total_seats=3)
        ids = [f"mixed-{index:03d}" for index in range(30)]
        for index, name in enumerate(ids):
            category = ("alarm", "noise", "disk")[index % 3]
            window.report(event(name, category))

        delivery = window.seal()
        expected = sorted(ids, key=lambda name: (rank_key("test-seed", name), name))[:3]
        self.assertEqual(sorted(delivery.event_ids), sorted(expected))
        self.assertTrue(all(s.seat is Seat.COMPETITIVE for s in delivery.samples))

    def test_fewer_events_than_seats_delivers_everything(self):
        window = make_window(total_seats=10, reserved={"alarm": 2})
        window.report(event("a", "alarm"))
        window.report(event("b", "noise"))
        delivery = window.seal()
        self.assertEqual(sorted(delivery.event_ids), ["a", "b"])
        self.assertEqual(window.stats().free_seats, 8)

    def test_seed_changes_which_events_win(self):
        results = {}
        for seed in ("seed-1", "seed-2"):
            window = make_window(total_seats=3, seed=seed)
            for index in range(30):
                window.report(event(f"e-{index:02d}", "alarm"))
            results[seed] = window.seal().event_ids
        self.assertNotEqual(results["seed-1"], results["seed-2"])
        # ...but each seed is reproducible.
        window = make_window(total_seats=3, seed="seed-1")
        for index in range(30):
            window.report(event(f"e-{index:02d}", "alarm"))
        self.assertEqual(window.seal().event_ids, results["seed-1"])

    def test_selection_is_independent_of_report_order(self):
        ids = [f"e-{index:02d}" for index in range(25)]
        forward = make_window(total_seats=6, reserved={"alarm": 2, "disk": 1})
        backward = make_window(total_seats=6, reserved={"alarm": 2, "disk": 1})
        category = {"alarm": "alarm", "disk": "disk"}

        def cat(name):
            return category.get(name.split("-")[0], "noise")

        for name in ids:
            forward.report(event(name, cat(name)))
        for name in reversed(ids):
            backward.report(event(name, cat(name)))

        # Round 1 has no alarm/disk events, so both should be pure competition.
        self.assertEqual(forward.seal().event_ids, backward.seal().event_ids)


class ClockAndSealTests(unittest.TestCase):
    def test_clock_does_not_influence_selection(self):
        early = make_window(total_seats=4, clock=ManualClock(T0))
        late = make_window(
            total_seats=4, clock=ManualClock(T0.replace(hour=23))
        )
        for index in range(12):
            early.report(event(f"e-{index}", "alarm"))
        for index in reversed(range(12)):
            late.report(event(f"e-{index}", "alarm"))
        self.assertEqual(early.seal().event_ids, late.seal().event_ids)

    def test_seal_is_idempotent(self):
        window = make_window(total_seats=2)
        window.report(event("a", "alarm"))
        first = window.seal()
        second = window.seal()
        self.assertEqual(first, second)
        self.assertEqual(first.sealed_at, second.sealed_at)

    def test_seal_uses_the_supplied_clock(self):
        clock = ManualClock(T0)
        window = make_window(total_seats=1, clock=clock)
        window.report(event("a", "alarm"))
        clock.advance(seconds=30)
        delivery = window.seal()
        self.assertEqual(delivery.sealed_at, T0.replace(second=30))

    def test_snapshot_is_provisional_and_matches_delivery_after_seal(self):
        window = make_window(total_seats=2)
        window.report(event("a", "alarm"))
        self.assertEqual(window.snapshot_ids(), ("a",))
        window.report(event("b", "alarm"))
        self.assertEqual(window.seal().event_ids, window.snapshot_ids())


if __name__ == "__main__":
    unittest.main()
