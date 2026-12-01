"""Diff-engine details: value identity, report classification, atomic commit."""

from __future__ import annotations

import unittest

from configcenter import ConfigCenter, ManualClock, canonical_value
from configcenter.diff import compare_deltas, InstanceDelta


def build() -> ConfigCenter:
    return ConfigCenter.build(
        global_config={"k": 1, "flag": False, "nested": {"a": [1, 2]}},
        groups={"prod": {"k": 10}},
        instances={"a": "prod", "b": "prod", "c": None},
        clock=ManualClock("2026-08-01T00:00:00Z"),
        secret=b"diff-secret",
    )


def delta(instance: str, key: str, before, after) -> InstanceDelta:
    return InstanceDelta(
        instance_id=instance,
        key=key,
        before_present=before is not None,
        before=before,
        after_present=after is not None,
        after=after,
    )


class ValueIdentityTests(unittest.TestCase):
    def test_json_types_are_not_confused(self) -> None:
        self.assertNotEqual(canonical_value(1), canonical_value(True))
        self.assertNotEqual(canonical_value(1), canonical_value("1"))
        self.assertEqual(
            canonical_value({"b": 2, "a": 1}), canonical_value({"a": 1, "b": 2})
        )

    def test_type_only_difference_is_reported_as_a_change(self) -> None:
        center = build()
        center.set_value("flag", 0)
        draft = center.draft()
        draft.set("flag", False)
        preview = center.preview(draft)
        self.assertEqual(
            {(d.instance_id, d.before, d.after) for d in preview.deltas},
            {("a", 0, False), ("b", 0, False), ("c", 0, False)},
        )
        self.assertIs(preview.deltas[0].after, False)

    def test_nested_value_change_is_detected(self) -> None:
        center = build()
        draft = center.draft()
        draft.set("nested", {"a": [1, 2, 3]})
        preview = center.preview(draft)
        self.assertEqual(
            {d.instance_id for d in preview.deltas}, {"a", "b", "c"}
        )
        # Someone pins 'c' to exactly the draft's target value.  'c' then has
        # no effective change at all, so it drops out of the reviewed set.
        center.set_value("nested", {"a": [1, 2, 3]}, scope="instance", instance="c")
        credential = center.approve(preview, reviewer="alice")
        result = center.publish(credential)
        self.assertFalse(result.ok)
        self.assertEqual(result.review.removed_instances, ["c"])
        self.assertEqual(
            [(d.instance_id, d.before, d.after) for d in result.new_preview.deltas],
            [
                ("a", {"a": [1, 2]}, {"a": [1, 2, 3]}),
                ("b", {"a": [1, 2]}, {"a": [1, 2, 3]}),
            ],
        )
        self.assertEqual(center.effective("c", "nested"), {"a": [1, 2, 3]})


class ReportClassificationTests(unittest.TestCase):
    def test_identical_sets_match(self) -> None:
        report = compare_deltas([delta("a", "k", 1, 2)], [delta("a", "k", 1, 2)])
        self.assertTrue(report.matched)
        self.assertEqual(report.to_dict()["matched"], True)

    def test_extra_object_is_reported_once(self) -> None:
        report = compare_deltas(
            [delta("a", "k", 1, 2)],
            [delta("a", "k", 1, 2), delta("b", "k", 1, 2)],
        )
        self.assertFalse(report.matched)
        self.assertEqual([d.instance_id for d in report.extra], ["b"])
        self.assertEqual(report.new_instances, ["b"])
        self.assertEqual(report.before_changed, [])
        self.assertEqual(report.after_changed, [])

    def test_missing_object_is_reported_once(self) -> None:
        report = compare_deltas(
            [delta("a", "k", 1, 2), delta("b", "k", 1, 2)],
            [delta("a", "k", 1, 2)],
        )
        self.assertEqual([d.instance_id for d in report.missing], ["b"])
        self.assertEqual(report.removed_instances, ["b"])

    def test_before_and_after_drift_are_separated(self) -> None:
        before_drift = compare_deltas([delta("a", "k", 1, 2)], [delta("a", "k", 5, 2)])
        self.assertEqual([d.instance_id for d in before_drift.before_changed], ["a"])
        self.assertEqual(before_drift.after_changed, [])

        after_drift = compare_deltas([delta("a", "k", 1, 2)], [delta("a", "k", 1, 7)])
        self.assertEqual([d.instance_id for d in after_drift.after_changed], ["a"])
        self.assertEqual(after_drift.before_changed, [])

    def test_unset_to_set_transition_counts_as_before_change(self) -> None:
        report = compare_deltas([delta("a", "k", 1, 2)], [delta("a", "k", None, 2)])
        self.assertEqual([d.instance_id for d in report.before_changed], ["a"])

    def test_describe_lists_object_level_lines(self) -> None:
        report = compare_deltas(
            [delta("a", "k", 1, 2)],
            [delta("a", "k", 1, 3), delta("b", "k", 4, 3)],
            message="context",
        )
        lines = report.describe()
        self.assertEqual(lines[0], "context")
        self.assertTrue(any("newly affected: b.k" in line for line in lines))
        self.assertTrue(any("target value changed: a.k" in line for line in lines))


class AtomicCommitTests(unittest.TestCase):
    def test_revision_increases_by_exactly_one_per_publish(self) -> None:
        center = build()
        draft = center.draft()
        draft.set("k", 20)
        credential = center.approve(center.preview(draft), reviewer="alice")
        before = center.revision
        result = center.publish(credential)
        self.assertTrue(result.ok)
        self.assertEqual(center.revision, before + 1)
        self.assertEqual(result.revision, before + 1)

    def test_direct_write_revision_also_advances_by_one(self) -> None:
        center = build()
        before = center.revision
        self.assertEqual(center.set_value("k", 99), before + 1)

    def test_snapshot_is_immutable_after_later_writes(self) -> None:
        center = build()
        snapshot = center.snapshot()
        center.set_value("k", 77)  # global write; group prod still wins for 'a'
        self.assertEqual(snapshot.resolve("a", "k"), 10)
        self.assertEqual(snapshot.resolve("c", "k"), 1)
        self.assertEqual(center.effective("a", "k"), 10)
        self.assertEqual(center.effective("c", "k"), 77)

    def test_publish_after_preview_is_isolated_from_other_previews(self) -> None:
        center = build()
        draft_one = center.draft()
        draft_one.set("k", 20)
        preview_one = center.preview(draft_one)

        draft_two = center.draft()
        draft_two.set("k", 30)
        preview_two = center.preview(draft_two)

        credential_one = center.approve(preview_one, reviewer="alice")
        self.assertTrue(center.publish(credential_one).ok)
        self.assertEqual(center.effective("c", "k"), 20)

        # The second preview was computed against the old catalog: its binding
        # no longer matches, so it must go back for review.  Only 'c' actually
        # reads the global layer, so only its original value drifted.
        credential_two = center.approve(preview_two, reviewer="alice")
        result = center.publish(credential_two)
        self.assertFalse(result.ok)
        self.assertEqual(
            [(d.instance_id, d.before, d.after) for d in result.review.before_changed],
            [("c", 20, 30)],
        )
        self.assertEqual(center.effective("c", "k"), 20)


class AlreadyAppliedTests(unittest.TestCase):
    def test_someone_else_applied_the_exact_change_requires_review(self) -> None:
        center = build()
        draft = center.draft()
        draft.set("k", 20, scope="instance", instance="c")
        credential = center.approve(center.preview(draft), reviewer="alice")
        center.set_value("k", 20, scope="instance", instance="c")  # same value, someone else

        result = center.publish(credential)
        self.assertFalse(result.ok)
        self.assertEqual(
            {d.instance_id for d in result.review.missing}, {"c"}
        )
        self.assertEqual(result.recomputed, [])
        self.assertEqual(center.effective("c", "k"), 20)
        # The fresh preview shows no effective change, so it cannot be approved.
        self.assertEqual(result.new_preview.deltas, ())


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
