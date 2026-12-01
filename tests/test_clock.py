"""Repeatable assertions for the controllable clock."""

from __future__ import annotations

import pathlib
import sys
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from leasecoord.clock import VirtualClock  # noqa: E402


class VirtualClockTests(unittest.TestCase):
    def test_starts_at_zero_by_default(self) -> None:
        clock = VirtualClock()
        self.assertEqual(clock.now(), 0.0)

    def test_advance_returns_new_time(self) -> None:
        clock = VirtualClock(start=1.5)
        self.assertEqual(clock.now(), 1.5)
        self.assertEqual(clock.advance(2.5), 4.0)
        self.assertEqual(clock.now(), 4.0)
        self.assertEqual(clock.advance(0), 4.0)

    def test_advance_to_absolute_moment(self) -> None:
        clock = VirtualClock()
        clock.advance(3)
        self.assertEqual(clock.advance_to(7), 7.0)
        self.assertEqual(clock.now(), 7.0)

    def test_cannot_move_backwards(self) -> None:
        clock = VirtualClock()
        clock.advance(5)
        with self.assertRaises(ValueError):
            clock.advance(-1)
        with self.assertRaises(ValueError):
            clock.advance_to(4)


if __name__ == "__main__":
    unittest.main()
