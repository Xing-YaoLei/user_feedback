"""Quota configuration and reservation validation."""

from __future__ import annotations

import unittest

from support import make_window, event

from bus_sampling import (
    QuotaError,
    SamplingError,
    SamplingSubscription,
    SubscriptionConfig,
    rank_key,
)


class TotalSeatsTests(unittest.TestCase):
    def test_default_is_twenty_samples_per_window(self):
        config = SubscriptionConfig()
        self.assertEqual(config.total_seats, 20)
        self.assertEqual(config.reserved_total, 0)
        self.assertEqual(config.competitive_budget, 20)

    def test_total_seats_must_be_positive_int(self):
        for bad in (0, -1):
            with self.subTest(total_seats=bad):
                with self.assertRaises(QuotaError):
                    SubscriptionConfig(total_seats=bad)
        for bad in (3.0, "3", True, None):
            with self.subTest(total_seats=bad):
                with self.assertRaises(QuotaError):
                    SubscriptionConfig(total_seats=bad)

    def test_reserved_sum_equal_to_total_is_allowed(self):
        config = SubscriptionConfig(total_seats=5, reserved={"a": 2, "b": 3})
        self.assertEqual(config.reserved_total, 5)
        self.assertEqual(config.competitive_budget, 0)

    def test_reserved_sum_above_total_is_rejected(self):
        with self.assertRaises(QuotaError) as caught:
            SubscriptionConfig(total_seats=4, reserved={"a": 3, "b": 2})
        message = str(caught.exception)
        self.assertIn("5", message)
        self.assertIn("4", message)

    def test_reserved_zero_is_allowed_and_means_no_guarantee(self):
        config = SubscriptionConfig(total_seats=3, reserved={"a": 0})
        self.assertEqual(config.reservation_for("a"), 0)
        self.assertEqual(config.competitive_budget, 3)

    def test_reserved_values_must_be_non_negative_ints(self):
        for bad in (-1, 1.5, "2", True):
            with self.subTest(bad=bad):
                with self.assertRaises(QuotaError):
                    SubscriptionConfig(total_seats=5, reserved={"a": bad})

    def test_reserved_category_names_must_be_non_empty_strings(self):
        for bad in ("", None, 3):
            with self.subTest(bad=bad):
                with self.assertRaises(QuotaError):
                    SubscriptionConfig(total_seats=5, reserved={bad: 1})

    def test_config_is_immutable(self):
        config = SubscriptionConfig(total_seats=5, reserved={"a": 1})
        with self.assertRaises(Exception):
            config.total_seats = 6  # type: ignore[misc]
        with self.assertRaises(TypeError):
            config.reserved["b"] = 2  # type: ignore[index]


class SubscriptionCreationTests(unittest.TestCase):
    def test_subscription_validates_quota_at_creation(self):
        with self.assertRaises(QuotaError):
            SamplingSubscription(
                total_seats=3, reserved={"alarm": 2, "security": 2}, seed=1
            )

    def test_subscription_accepts_a_prebuilt_config(self):
        config = SubscriptionConfig(total_seats=6, reserved={"alarm": 1}, seed="s")
        subscription = SamplingSubscription(config=config)
        self.assertIs(subscription.config, config)

    def test_subscription_rejects_config_plus_options(self):
        config = SubscriptionConfig(total_seats=6, seed="s")
        with self.assertRaises(SamplingError):
            SamplingSubscription(config=config, total_seats=7)

    def test_strict_categories_is_opt_in(self):
        self.assertFalse(SubscriptionConfig().strict_categories)
        config = SubscriptionConfig(strict_categories=True)
        with self.assertRaises(QuotaError):
            SubscriptionConfig(strict_categories="yes")  # type: ignore[arg-type]
        self.assertTrue(config.strict_categories)


class SeedTests(unittest.TestCase):
    def test_rank_key_is_stable_and_seed_dependent(self):
        first = rank_key("seed-a", "alarm-1")
        self.assertEqual(first, rank_key("seed-a", "alarm-1"))
        self.assertNotEqual(first, rank_key("seed-b", "alarm-1"))
        self.assertEqual(len(first), 16)
        int(first, 16)  # parseable hex

    def test_rank_key_rejects_empty_event_id(self):
        for bad in ("", None, 3):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    rank_key("seed", bad)  # type: ignore[arg-type]

    def test_seed_type_is_checked(self):
        with self.assertRaises(QuotaError):
            SubscriptionConfig(seed=3.5)  # type: ignore[arg-type]


if __name__ == "__main__":
    unittest.main()
