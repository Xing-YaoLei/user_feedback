"""Additional publish nuances: shadowed newcomers, multi-key drafts, deletes."""

from __future__ import annotations

import unittest

from configcenter import ConfigCenter, DELETE, ManualClock


def build() -> ConfigCenter:
    center = ConfigCenter.build(
        global_config={"http.timeout_ms": 1000, "http.retries": 2},
        groups={"prod": {"http.timeout_ms": 1500}},
        instances={"prod-a": "prod", "prod-b": "prod", "lab-1": None},
        clock=ManualClock("2026-07-01T00:00:00Z"),
        secret=b"nuance-secret",
    )
    return center


def triples(records) -> set[tuple[str, str, object, object]]:
    return {
        (record["instance"], record["key"], record["before"], record["after"])
        for record in records
    }


class ShadowedNewcomerTests(unittest.TestCase):
    def test_new_instance_pinned_to_the_target_value_does_not_block_publish(self) -> None:
        center = build()
        draft = center.draft()
        draft.set("http.timeout_ms", 2500, scope="group", group="prod")
        credential = center.approve(center.preview(draft), reviewer="alice")

        # A newcomer joins prod but already pins the same value, so its
        # effective configuration would not change at all.
        center.register_instance("prod-d", group="prod")
        center.set_value("http.timeout_ms", 2500, scope="instance", instance="prod-d")

        result = center.publish(credential)
        self.assertTrue(result.ok, result.message)
        self.assertEqual(center.effective("prod-d", "http.timeout_ms"), 2500)
        self.assertEqual(center.effective("prod-a", "http.timeout_ms"), 2500)

    def test_new_instance_in_another_group_does_not_block_publish(self) -> None:
        center = build()
        draft = center.draft()
        draft.set("http.timeout_ms", 2500, scope="group", group="prod")
        credential = center.approve(center.preview(draft), reviewer="alice")
        center.register_instance("stage-x", group=None)
        result = center.publish(credential)
        self.assertTrue(result.ok, result.message)
        self.assertEqual(center.effective("stage-x", "http.timeout_ms"), 1000)


class MultiKeyDraftTests(unittest.TestCase):
    def test_credential_covers_every_key_and_instance_pair(self) -> None:
        center = build()
        draft = center.draft(description="prod tuning")
        draft.set("http.timeout_ms", 2500, scope="group", group="prod")
        draft.set("http.retries", 6)
        credential = center.approve(center.preview(draft), reviewer="alice")

        self.assertEqual(
            triples(credential.payload.targets),
            {
                ("prod-a", "http.timeout_ms", 1500, 2500),
                ("prod-b", "http.timeout_ms", 1500, 2500),
                ("prod-a", "http.retries", 2, 6),
                ("prod-b", "http.retries", 2, 6),
                ("lab-1", "http.retries", 2, 6),
            },
        )
        self.assertEqual(credential.affected_keys, ["http.retries", "http.timeout_ms"])

        result = center.publish(credential)
        self.assertTrue(result.ok, result.message)
        self.assertEqual(center.effective("lab-1", "http.retries"), 6)
        self.assertEqual(center.effective("prod-a", "http.timeout_ms"), 2500)

    def test_unrelated_key_change_on_an_affected_instance_does_not_block(self) -> None:
        center = build()
        draft = center.draft()
        draft.set("http.timeout_ms", 2500, scope="group", group="prod")
        credential = center.approve(center.preview(draft), reviewer="alice")

        # prod-a is affected by the draft, but this change touches another key.
        center.set_value("http.retries", 11, scope="instance", instance="prod-a")

        result = center.publish(credential)
        self.assertTrue(result.ok, result.message)
        self.assertEqual(center.effective("prod-a", "http.retries"), 11)
        self.assertEqual(center.effective("prod-a", "http.timeout_ms"), 2500)

    def test_partial_drift_rejects_the_whole_draft(self) -> None:
        center = build()
        draft = center.draft()
        draft.set("http.timeout_ms", 2500, scope="group", group="prod")
        draft.set("http.retries", 6)
        credential = center.approve(center.preview(draft), reviewer="alice")
        center.set_value("http.retries", 3)  # one of the approved "before" values moved

        result = center.publish(credential)
        self.assertFalse(result.ok)
        # Nothing applied, not even the unaffected part of the draft.
        self.assertEqual(center.layer_values("group", "prod")["http.timeout_ms"], 1500)
        self.assertEqual(center.effective("prod-a", "http.timeout_ms"), 1500)
        self.assertEqual(center.effective("prod-a", "http.retries"), 3)
        self.assertEqual(
            {(d.instance_id, d.key) for d in result.review.before_changed},
            {("prod-a", "http.retries"), ("prod-b", "http.retries"), ("lab-1", "http.retries")},
        )


class DeleteDraftTests(unittest.TestCase):
    def test_delete_override_shows_lower_layer_value(self) -> None:
        center = build()
        draft = center.draft()
        draft.set(
            "http.timeout_ms",
            DELETE,
            scope="group",
            group="prod",
        )
        preview = center.preview(draft)
        self.assertEqual(
            {(d.instance_id, d.before, d.after) for d in preview.deltas},
            {("prod-a", 1500, 1000), ("prod-b", 1500, 1000)},
        )
        credential = center.approve(preview, reviewer="alice")
        result = center.publish(credential)
        self.assertTrue(result.ok, result.message)
        self.assertEqual(center.effective("prod-a", "http.timeout_ms"), 1000)
        self.assertEqual(center.layer_values("group", "prod"), {})

    def test_delete_of_absent_key_is_a_no_op(self) -> None:
        center = build()
        draft = center.draft()
        draft.delete("http.retries", scope="group", group="prod")
        preview = center.preview(draft)
        self.assertEqual(preview.deltas, ())
        self.assertEqual(preview.layer_changes, ())

    def test_concurrent_delete_of_the_reviewed_before_value_forces_review(self) -> None:
        center = build()
        draft = center.draft()
        draft.set("http.timeout_ms", 2500, scope="group", group="prod")
        credential = center.approve(center.preview(draft), reviewer="alice")
        center.delete_value("http.timeout_ms", scope="group", group="prod")

        result = center.publish(credential)
        self.assertFalse(result.ok)
        self.assertEqual(
            {(d.instance_id, d.before, d.after) for d in result.review.before_changed},
            {("prod-a", 1000, 2500), ("prod-b", 1000, 2500)},
        )
        self.assertEqual(center.effective("prod-a", "http.timeout_ms"), 1000)


class InstanceMutationDraftTests(unittest.TestCase):
    def test_add_instance_draft_publishes_consistently(self) -> None:
        center = build()
        draft = center.draft(description="onboard prod-c")
        draft.add_instance("prod-c", group="prod")
        preview = center.preview(draft)
        self.assertEqual(preview.affected_instances, ["prod-c"])
        credential = center.approve(preview, reviewer="alice")
        result = center.publish(credential)
        self.assertTrue(result.ok, result.message)
        self.assertEqual(center.group_of("prod-c"), "prod")
        self.assertEqual(center.effective("prod-c", "http.timeout_ms"), 1500)

    def test_conflicting_concurrent_creation_forces_review(self) -> None:
        center = build()
        draft = center.draft()
        draft.add_instance("prod-c", group="prod")
        credential = center.approve(center.preview(draft), reviewer="alice")
        center.register_instance("prod-c", group="lab")
        result = center.publish(credential)
        self.assertFalse(result.ok)
        self.assertTrue(result.review.conflict)
        self.assertIn("prod-c", result.review.message)
        self.assertEqual(center.group_of("prod-c"), "lab")
        # Nothing was written and the instance keeps reading its current group.
        self.assertEqual(center.effective("prod-c", "http.timeout_ms"), 1000)
        self.assertIsNotNone(result.new_preview)

    def test_conflicting_creation_still_previews_the_rest_of_the_draft(self) -> None:
        center = build()
        draft = center.draft()
        draft.add_instance("prod-c", group="prod")
        draft.set("http.retries", 9, scope="group", group="prod")
        credential = center.approve(center.preview(draft), reviewer="alice")
        center.register_instance("prod-c", group="lab")
        result = center.publish(credential)
        self.assertFalse(result.ok)
        self.assertTrue(result.review.conflict)
        # The reviewable difference is the part of the draft that still fits.
        self.assertEqual(
            {(d.instance_id, d.key, d.before, d.after) for d in result.new_preview.deltas},
            {
                ("prod-a", "http.retries", 2, 9),
                ("prod-b", "http.retries", 2, 9),
            },
        )
        self.assertEqual(center.effective("prod-a", "http.retries"), 2)
        self.assertEqual(center.effective("prod-c", "http.retries"), 2)

    def test_adding_an_instance_already_created_by_someone_else_needs_review(self) -> None:
        center = build()
        draft = center.draft()
        draft.add_instance("prod-c", group="prod")
        credential = center.approve(center.preview(draft), reviewer="alice")
        # The concurrent actor did exactly what the draft wanted.  The reviewed
        # object ("prod-c appears") no longer describes a change, so the
        # credential is not silently spent on a different statement.
        center.register_instance("prod-c", group="prod")

        result = center.publish(credential)
        self.assertFalse(result.ok)
        self.assertEqual(result.review.removed_instances, ["prod-c"])
        self.assertEqual(center.effective("prod-c", "http.timeout_ms"), 1500)

    def test_move_draft_publishes_after_unrelated_changes(self) -> None:
        center = build()
        draft = center.draft()
        draft.move_instance("lab-1", "prod")
        credential = center.approve(center.preview(draft), reviewer="alice")
        center.set_value("http.retries", 4, scope="instance", instance="prod-b")
        result = center.publish(credential)
        self.assertTrue(result.ok, result.message)
        self.assertEqual(center.group_of("lab-1"), "prod")
        self.assertEqual(center.effective("lab-1", "http.timeout_ms"), 1500)
        self.assertEqual(center.effective("prod-b", "http.retries"), 4)


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
