"""Unit tests for prefix segment containment and validity windows."""

from __future__ import annotations

import unittest
from datetime import datetime, timedelta, timezone

from service_catalog import InvalidInterval, Prefix, TimeWindow

UTC = timezone.utc
T0 = datetime(2026, 1, 1, tzinfo=UTC)
T1 = datetime(2026, 2, 1, tzinfo=UTC)


class PrefixTests(unittest.TestCase):
    def test_segment_boundary_blocks_string_prefix_trap(self) -> None:
        # "pay." must NOT cover "payment" even though the raw strings share a
        # prefix -- the first segment differs.
        self.assertTrue(Prefix("pay.").contains("pay.refund"))
        self.assertTrue(Prefix("pay.").contains("pay/refund/retry"))
        self.assertFalse(Prefix("pay.").contains("payment"))
        self.assertFalse(Prefix("pay").contains("payments"))

    def test_equality_and_inverse(self) -> None:
        self.assertEqual(Prefix("pay.refund."), Prefix("pay/refund/"))
        self.assertEqual(Prefix("pay.refund"), "pay.refund")
        self.assertTrue(Prefix("pay.refund.").is_within("pay."))
        self.assertFalse(Prefix("pay.").is_within("pay.refund."))

    def test_root_prefix_covers_everything(self) -> None:
        root = Prefix("")
        self.assertTrue(root.contains("anything.at.all"))
        self.assertEqual(root.segments, ())

    def test_depth(self) -> None:
        self.assertEqual(Prefix("pay.").depth(), 1)
        self.assertEqual(Prefix("pay.refund.retry").depth(), 3)

    def test_rejects_non_string(self) -> None:
        with self.assertRaises(TypeError):
            Prefix(123)  # type: ignore[arg-type]


class TimeWindowTests(unittest.TestCase):
    def test_half_open_boundaries(self) -> None:
        window = TimeWindow(T0, T1)
        self.assertTrue(window.contains(T0))
        self.assertTrue(window.contains(T0 + timedelta(seconds=1)))
        self.assertFalse(window.contains(T1))
        self.assertFalse(window.contains(T1 + timedelta(seconds=1)))

    def test_open_bounds(self) -> None:
        self.assertTrue(TimeWindow(None, None).contains(datetime(2099, 1, 1, tzinfo=UTC)))
        self.assertTrue(TimeWindow(T0, None).contains(datetime(2099, 1, 1, tzinfo=UTC)))
        self.assertFalse(TimeWindow(None, T1).contains(T1))

    def test_iso_string_input(self) -> None:
        window = TimeWindow("2026-01-01T00:00:00Z", "2026-02-01T00:00:00+00:00")
        self.assertTrue(window.contains("2026-01-15T12:00:00Z"))
        self.assertFalse(window.contains("2026-02-01T00:00:00Z"))

    def test_naive_datetime_assumed_utc(self) -> None:
        window = TimeWindow(datetime(2026, 1, 1), datetime(2026, 2, 1))
        self.assertEqual(window.start.tzinfo, UTC)

    def test_contains_window_nesting(self) -> None:
        outer = TimeWindow(T0, T1)
        inner = TimeWindow(T0 + timedelta(days=1), T1 - timedelta(days=1))
        self.assertTrue(outer.contains_window(inner))
        self.assertTrue(outer.contains_window(outer))  # equal allowed
        outside_end = TimeWindow(T0, T1 + timedelta(days=1))
        self.assertFalse(outer.contains_window(outside_end))
        outside_start = TimeWindow(T0 - timedelta(days=1), T1)
        self.assertFalse(outer.contains_window(outside_start))

    def test_intersection(self) -> None:
        a = TimeWindow(datetime(2026, 1, 1, tzinfo=UTC), datetime(2026, 6, 1, tzinfo=UTC))
        b = TimeWindow(datetime(2026, 3, 1, tzinfo=UTC), datetime(2026, 9, 1, tzinfo=UTC))
        common = a.intersect(b)
        self.assertEqual(common.start, datetime(2026, 3, 1, tzinfo=UTC))
        self.assertEqual(common.end, datetime(2026, 6, 1, tzinfo=UTC))

    def test_invalid_interval_raises(self) -> None:
        with self.assertRaises(InvalidInterval):
            TimeWindow(T1, T0)
        with self.assertRaises(InvalidInterval):
            TimeWindow(T0, T0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
