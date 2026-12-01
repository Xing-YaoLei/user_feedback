"""Tests for the half-open KeyRange math and coercion helpers."""

import unittest

from service_discovery.ranges import KeyRange, as_range, merge_ranges, subtract_many


class TestKeyRange(unittest.TestCase):
    def test_basic_and_length(self):
        r = KeyRange(0, 100)
        self.assertEqual(r.length, 100)
        self.assertFalse(r.is_empty())
        self.assertTrue(KeyRange(5, 5).is_empty())
        self.assertTrue(r.contains(0))
        self.assertTrue(r.contains(99))
        self.assertFalse(r.contains(100))
        self.assertFalse(r.contains(-1))

    def test_invalid_bounds(self):
        with self.assertRaises(ValueError):
            KeyRange(10, 5)
        with self.assertRaises(TypeError):
            KeyRange(0, "10")  # type: ignore[arg-type]
        with self.assertRaises(TypeError):
            KeyRange(True, 10)  # type: ignore[arg-type]

    def test_equality_hash_and_pair(self):
        self.assertEqual(KeyRange(0, 10), KeyRange(0, 10))
        self.assertEqual(hash(KeyRange(0, 10)), hash(KeyRange(0, 10)))
        self.assertEqual(KeyRange.from_pair((3, 7)).to_pair(), (3, 7))
        with self.assertRaises(ValueError):
            KeyRange.from_pair((1, 2, 3))

    def test_intersect(self):
        self.assertEqual(KeyRange(0, 100).intersect(KeyRange(50, 150)), KeyRange(50, 100))
        self.assertIsNone(KeyRange(0, 10).intersect(KeyRange(10, 20)))
        # Touching endpoints do not overlap for half-open ranges.
        self.assertTrue(KeyRange(0, 10).overlaps(KeyRange(5, 15)))
        self.assertFalse(KeyRange(0, 10).overlaps(KeyRange(10, 20)))

    def test_subtract(self):
        self.assertEqual(
            KeyRange(0, 200).subtract(KeyRange(50, 150)),
            [KeyRange(0, 50), KeyRange(150, 200)],
        )
        self.assertEqual(KeyRange(0, 100).subtract(KeyRange(0, 100)), [])
        self.assertEqual(KeyRange(0, 100).subtract(KeyRange(200, 300)), [KeyRange(0, 100)])
        self.assertEqual(
            subtract_many(KeyRange(0, 100), [KeyRange(0, 25), KeyRange(25, 75), KeyRange(75, 100)]),
            (),
        )

    def test_merge_ranges_merges_overlap_and_adjacency(self):
        merged = merge_ranges([KeyRange(100, 200), KeyRange(0, 50), KeyRange(40, 100)])
        self.assertEqual(merged, (KeyRange(0, 200),))
        # Adjacent half-open pieces merge into one continuous range.
        self.assertEqual(
            merge_ranges([KeyRange(100, 200), KeyRange(0, 100)]),
            (KeyRange(0, 200),),
        )
        # Gaps stay separate.
        self.assertEqual(
            merge_ranges([KeyRange(0, 10), KeyRange(20, 30)]),
            (KeyRange(0, 10), KeyRange(20, 30)),
        )
        self.assertEqual(merge_ranges([]), ())

    def test_as_range(self):
        existing = KeyRange(1, 2)
        self.assertIs(as_range(existing), existing)
        self.assertEqual(as_range((0, 9)), KeyRange(0, 9))
        self.assertEqual(as_range([0, 9]), KeyRange(0, 9))
        with self.assertRaises(TypeError):
            as_range("0-9")  # type: ignore[arg-type]


if __name__ == "__main__":
    unittest.main()
