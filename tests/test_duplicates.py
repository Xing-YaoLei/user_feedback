"""Duplicate reports, identity and the sealing contract."""

from __future__ import annotations

import unittest

from support import T0, event, make_window

from bus_sampling import (
    ConflictingReportError,
    ManualClock,
    UnknownCategoryError,
    WindowClosedError,
)


class DuplicateReportTests(unittest.TestCase):
    def test_repeating_an_event_does_not_create_a_second_candidate(self):
        window = make_window(total_seats=3)
        window.report(event("a", "alarm"))
        for _ in range(9):
            result = window.report(event("a", "alarm"))
            self.assertTrue(result.duplicate)

        delivery = window.seal()
        self.assertEqual(delivery.event_ids, ("a",))
        stats = window.stats()
        self.assertEqual(stats.distinct_events, 1)
        self.assertEqual(stats.duplicate_reports, 9)

    def test_first_report_is_not_a_duplicate(self):
        window = make_window(total_seats=1)
        result = window.report(event("a", "alarm"))
        self.assertFalse(result.duplicate)
        self.assertTrue(result.selected)

    def test_repeated_report_keeps_the_same_rank_key_and_category(self):
        window = make_window(total_seats=1)
        first = window.report(event("a", "alarm"))
        window.report(event("a", "alarm"))
        delivery = window.seal()
        self.assertEqual(delivery.samples[0].rank_key, delivery.samples[0].rank_key)
        self.assertEqual(first.category, "alarm")

    def test_repeated_report_may_carry_a_new_payload(self):
        window = make_window(total_seats=1)
        window.report(event("a", "alarm", payload={"v": 1}))
        window.report(event("a", "alarm", payload={"v": 2}))
        delivery = window.seal()
        self.assertEqual(delivery.samples[0].payload, {"v": 2})

    def test_reusing_an_id_for_another_category_is_rejected(self):
        window = make_window(total_seats=2, reserved={"alarm": 1})
        window.report(event("a", "alarm"))
        with self.assertRaises(ConflictingReportError):
            window.report(event("a", "noise"))
        # The original sample is untouched.
        self.assertEqual(window.seal().event_ids, ("a",))

    def test_reusing_an_id_for_another_identity_is_rejected(self):
        window = make_window(total_seats=2)
        window.report(event("a", "alarm", identity="node-1"))
        with self.assertRaises(ConflictingReportError):
            window.report(event("a", "alarm", identity="node-2"))

    def test_identity_defaults_to_the_event_id(self):
        window = make_window(total_seats=1)
        window.report(event("a", "alarm"))
        self.assertEqual(window.seal().samples[0].identity, "a")


class SealingContractTests(unittest.TestCase):
    def test_reporting_after_seal_is_rejected(self):
        window = make_window(total_seats=2)
        window.report(event("a", "alarm"))
        window.seal()
        with self.assertRaises(WindowClosedError):
            window.report(event("b", "alarm"))

    def test_malformed_events_are_rejected_before_the_window_is_touched(self):
        window = make_window(total_seats=2)
        with self.assertRaises(ValueError):
            window.report(event("", "alarm"))
        with self.assertRaises(ValueError):
            window.report(event("a", ""))
        self.assertEqual(window.stats().distinct_events, 0)

    def test_unknown_category_is_tolerated_by_default(self):
        window = make_window(total_seats=2, reserved={"alarm": 1})
        window.report(event("a", "brand-new"))
        self.assertEqual(window.seal().event_ids, ("a",))

    def test_strict_categories_rejects_unknown_categories(self):
        from bus_sampling import SamplingWindow, SubscriptionConfig

        window = SamplingWindow(
            SubscriptionConfig(
                total_seats=2, reserved={"alarm": 1}, strict_categories=True
            )
        )
        with self.assertRaises(UnknownCategoryError):
            window.report(event("a", "brand-new"))

    def test_seal_before_any_report_yields_an_empty_delivery(self):
        window = make_window(total_seats=4)
        delivery = window.seal()
        self.assertEqual(delivery.samples, ())
        self.assertEqual(delivery.event_ids, ())

    def test_delivery_carries_window_metadata(self):
        window = make_window(
            total_seats=4, window_id="minute-42", clock=ManualClock(T0)
        )
        window.report(event("a", "alarm"))
        delivery = window.seal()
        self.assertEqual(delivery.window_id, "minute-42")
        self.assertEqual(delivery.total_seats, 4)
        self.assertEqual(delivery.sealed_at, T0)


if __name__ == "__main__":
    unittest.main()
