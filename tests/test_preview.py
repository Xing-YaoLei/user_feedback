"""Preview: the exact instances whose effective value would change."""

from __future__ import annotations

import unittest

from configcenter import ConfigCenter, ManualClock
from configcenter.errors import (
    InstanceExistsError,
    InstanceNotFoundError,
    PreviewStateError,
)


def build() -> ConfigCenter:
    center = ConfigCenter.build(
        global_config={"http.timeout_ms": 1000, "http.retries": 2},
        groups={"prod": {"http.timeout_ms": 1500}, "staging": {}},
        instances={
            "prod-a": "prod",
            "prod-b": "prod",
            "prod-c": "prod",
            "stage-a": "staging",
            "lab-1": None,
        },
        clock=ManualClock("2026-05-01T00:00:00Z"),
        secret=b"test-secret",
    )
    center.set_value("http.timeout_ms", 2000, scope="instance", instance="prod-c")
    return center


def delta_triples(preview) -> set[tuple[str, str, object, object]]:
    return {
        (delta.instance_id, delta.key, delta.before, delta.after)
        for delta in preview.deltas
    }


class PreviewDiffTests(unittest.TestCase):
    def setUp(self) -> None:
        self.center = build()

    def test_group_change_lists_only_instances_it_reaches(self) -> None:
        draft = self.center.draft(description="raise prod timeout")
        draft.set("http.timeout_ms", 2500, scope="group", group="prod")
        preview = self.center.preview(draft)

        # prod-c is pinned at instance level, so it is unaffected.
        self.assertEqual(
            delta_triples(preview),
            {
                ("prod-a", "http.timeout_ms", 1500, 2500),
                ("prod-b", "http.timeout_ms", 1500, 2500),
            },
        )
        self.assertEqual(preview.affected_instances, ["prod-a", "prod-b"])

    def test_global_change_reaches_every_instance_without_override(self) -> None:
        draft = self.center.draft()
        draft.set("http.retries", 5)
        preview = self.center.preview(draft)

        self.assertEqual(
            {delta.instance_id for delta in preview.deltas},
            {"prod-a", "prod-b", "prod-c", "stage-a", "lab-1"},
        )
        for delta in preview.deltas:
            self.assertEqual((delta.before, delta.after), (2, 5))
            self.assertEqual(delta.before_source, "global")
            self.assertEqual(delta.after_source, "global")

    def test_write_shadowed_at_instance_level_produces_no_delta(self) -> None:
        draft = self.center.draft()
        draft.set("http.timeout_ms", 4000)  # global write only
        draft.set("http.timeout_ms", 2500, scope="group", group="prod")
        preview = self.center.preview(draft)

        # prod-c stays 2000 in both snapshots, yet the global/group objects
        # did change.  The layer diff records that; the instance diff does not.
        self.assertNotIn("prod-c", preview.affected_instances)
        layer_owners = {(change.scope, change.owner) for change in preview.layer_changes}
        self.assertEqual(layer_owners, {("global", None), ("group", "prod")})

    def test_new_instance_is_previewed_with_unset_before(self) -> None:
        draft = self.center.draft()
        draft.add_instance("prod-d", group="prod")
        preview = self.center.preview(draft)

        instance_deltas = [d for d in preview.deltas if d.instance_id == "prod-d"]
        self.assertTrue(instance_deltas)
        for delta in instance_deltas:
            self.assertFalse(delta.before_present)
            self.assertIsNone(delta.before)
            self.assertTrue(delta.after_present)
            self.assertTrue(delta.instance_added)
        values = {d.key: d.after for d in instance_deltas}
        self.assertEqual(
            values, {"http.timeout_ms": 1500, "http.retries": 2}
        )

    def test_instance_override_delete_is_reported(self) -> None:
        draft = self.center.draft()
        draft.delete("http.timeout_ms", scope="instance", instance="prod-c")
        preview = self.center.preview(draft)

        self.assertEqual(
            delta_triples(preview),
            {("prod-c", "http.timeout_ms", 2000, 1500)},
        )

    def test_no_op_draft_yields_empty_preview(self) -> None:
        draft = self.center.draft()
        draft.set("http.timeout_ms", 1500, scope="group", group="prod")  # same value
        preview = self.center.preview(draft)
        self.assertEqual(preview.deltas, ())
        self.assertFalse(preview.has_effective_change)

    def test_preview_does_not_mutate_the_catalog(self) -> None:
        before = self.center.effective("prod-a", "http.timeout_ms")
        revision_before = self.center.revision
        draft = self.center.draft()
        draft.set("http.timeout_ms", 9999, scope="group", group="prod")
        self.center.preview(draft)
        self.assertEqual(self.center.effective("prod-a", "http.timeout_ms"), before)
        self.assertEqual(self.center.revision, revision_before)

    def test_draft_is_not_affected_by_later_caller_mutation(self) -> None:
        payload = {"timeout": 1}
        draft = self.center.draft()
        draft.set("structured", payload)
        payload["timeout"] = 2
        preview = self.center.preview(draft)
        structured = [d for d in preview.deltas if d.key == "structured"]
        self.assertTrue(structured)
        for delta in structured:
            self.assertEqual(delta.after, {"timeout": 1})

    def test_preview_is_frozen_even_if_the_draft_is_extended_afterwards(self) -> None:
        draft = self.center.draft()
        draft.set("http.timeout_ms", 2500, scope="group", group="prod")
        preview = self.center.preview(draft)
        self.assertEqual(preview.affected_instances, ["prod-a", "prod-b"])

        # Reusing the builder afterwards must not rewrite the earlier preview
        # or the credential issued from it.
        draft.set("http.timeout_ms", 9999)
        credential = self.center.approve(preview, reviewer="alice")
        result = self.center.publish(credential)
        self.assertTrue(result.ok, result.message)
        self.assertEqual(self.center.effective("prod-a", "http.timeout_ms"), 2500)
        self.assertEqual(self.center.effective("stage-a", "http.timeout_ms"), 1000)

    def test_preview_of_conflicting_instance_add_is_rejected(self) -> None:
        draft = self.center.draft()
        draft.add_instance("prod-a", group="prod")
        with self.assertRaises(InstanceExistsError):
            self.center.preview(draft)

    def test_preview_of_missing_instance_move_is_rejected(self) -> None:
        draft = self.center.draft()
        draft.move_instance("ghost", "prod")
        with self.assertRaises(InstanceNotFoundError):
            self.center.preview(draft)

    def test_approving_an_empty_preview_is_refused(self) -> None:
        draft = self.center.draft()
        draft.set("http.timeout_ms", 1500, scope="group", group="prod")
        preview = self.center.preview(draft)
        with self.assertRaises(PreviewStateError):
            self.center.approve(preview, reviewer="alice")

    def test_preview_serialises_without_error(self) -> None:
        draft = self.center.draft(description="x")
        draft.set("http.timeout_ms", 2500, scope="group", group="prod")
        preview = self.center.preview(draft)
        payload = preview.to_dict()
        self.assertEqual(payload["description"], "x")
        self.assertEqual(payload["affected_instances"], ["prod-a", "prod-b"])
        self.assertEqual(len(payload["deltas"]), 2)
        self.assertEqual(payload["layer_changes"][0]["scope"], "group")


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
