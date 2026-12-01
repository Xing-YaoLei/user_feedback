"""Tests for shard directory planning (relevant shards + unassigned ranges)."""

import unittest

from service_discovery.directory import ShardDirectory, build_plan, parse_directory
from service_discovery.ranges import KeyRange


def dir_v1() -> ShardDirectory:
    return parse_directory(
        {
            "version": 1,
            "shards": {
                "alpha": [[0, 100]],
                "beta": [[100, 200]],
            },
        }
    )


class TestDirectoryPlan(unittest.TestCase):
    def test_full_scope_maps_to_all_shards(self):
        plan = build_plan(dir_v1(), KeyRange(0, 200))
        self.assertEqual(plan.version, 1)
        self.assertEqual(plan.shard_ids, ("alpha", "beta"))
        self.assertEqual(
            [(p.shard_id, p.range) for p in plan.pieces],
            [("alpha", KeyRange(0, 100)), ("beta", KeyRange(100, 200))],
        )
        self.assertEqual(plan.unassigned, ())

    def test_partial_overlap_clips_pieces(self):
        plan = build_plan(dir_v1(), KeyRange(25, 150))
        self.assertEqual(
            [(p.shard_id, p.range, p.owned_range) for p in plan.pieces],
            [
                ("alpha", KeyRange(25, 100), KeyRange(0, 100)),
                ("beta", KeyRange(100, 150), KeyRange(100, 200)),
            ],
        )

    def test_scope_inside_one_shard(self):
        plan = build_plan(dir_v1(), KeyRange(10, 20))
        self.assertEqual(len(plan.pieces), 1)
        self.assertEqual(plan.pieces[0].shard_id, "alpha")
        self.assertEqual(plan.pieces[0].range, KeyRange(10, 20))

    def test_unassigned_ranges_reported(self):
        directory = parse_directory({"version": 3, "shards": {"only": [[50, 150]]}})
        plan = build_plan(directory, KeyRange(0, 200))
        self.assertEqual(
            [(p.shard_id, p.range) for p in plan.pieces],
            [("only", KeyRange(50, 150))],
        )
        self.assertEqual(plan.unassigned, (KeyRange(0, 50), KeyRange(150, 200)))

    def test_deterministic_ordering_with_multiple_ranges(self):
        directory = ShardDirectory(
            version=1,
            assignments={
                "z": (KeyRange(300, 400), KeyRange(0, 100)),
                "a": (KeyRange(100, 200),),
            },
        )
        plan = directory.plan(KeyRange(0, 400))
        self.assertEqual(
            [(p.shard_id, p.range.start) for p in plan.pieces],
            [("z", 0), ("a", 100), ("z", 300)],
        )

    def test_directory_rejects_bad_version(self):
        with self.assertRaises(TypeError):
            ShardDirectory(version=True, assignments={})  # type: ignore[arg-type]
        with self.assertRaises(ValueError):
            ShardDirectory(version=-1, assignments={})

    def test_rebalance_changes_relevant_shards(self):
        v2 = parse_directory(
            {
                "version": 2,
                "shards": {
                    "old": [[0, 100]],
                    "new": [[100, 200]],
                },
            }
        )
        plan = v2.plan(KeyRange(0, 200))
        # QueryPlan.shard_ids follows key-space position of the pieces.
        self.assertEqual(plan.shard_ids, ("old", "new"))
        # ShardDirectory.shard_ids() is sorted by shard id.
        self.assertEqual(v2.shard_ids(), ("new", "old"))
        self.assertEqual(
            [(p.shard_id, str(p.range)) for p in plan.pieces],
            [("old", "[0, 100)"), ("new", "[100, 200)")],
        )


if __name__ == "__main__":
    unittest.main()
