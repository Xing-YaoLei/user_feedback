"""Publish semantics: approval binding, concurrency and refusal behaviour."""

from __future__ import annotations

import unittest

from configcenter import ConfigCenter, ManualClock
from configcenter.errors import (
    CredentialConsumedError,
    CredentialStateError,
    InvalidCredentialError,
    PreviewStateError,
)


def build() -> ConfigCenter:
    center = ConfigCenter.build(
        global_config={"http.timeout_ms": 1000, "http.retries": 2, "feature.x": False},
        groups={
            "prod": {"http.timeout_ms": 1500},
            "staging": {"http.timeout_ms": 1200},
        },
        instances={
            "prod-a": "prod",
            "prod-b": "prod",
            "prod-c": "prod",
            "stage-a": "staging",
            "lab-1": None,
        },
        clock=ManualClock("2026-06-01T09:00:00Z"),
        secret=b"publish-secret",
    )
    center.set_value("http.timeout_ms", 2000, scope="instance", instance="prod-c")
    return center


def approved_triples(records) -> set[tuple[str, str, object, object]]:
    return {
        (record["instance"], record["key"], record["before"], record["after"])
        for record in records
    }


def group_timeout_draft(center: ConfigCenter, value: int = 2500):
    draft = center.draft(description=f"set prod timeout to {value}")
    draft.set("http.timeout_ms", value, scope="group", group="prod")
    return draft


class PublishHappyPathTests(unittest.TestCase):
    def test_publish_applies_only_the_reviewed_change(self) -> None:
        center = build()
        preview = center.preview(group_timeout_draft(center))
        credential = center.approve(preview, reviewer="alice")
        result = center.publish(credential, reviewer="alice")

        self.assertTrue(result.ok)
        self.assertEqual(result.status, "published")
        self.assertEqual(
            approved_triples(result.recomputed),
            {
                ("prod-a", "http.timeout_ms", 1500, 2500),
                ("prod-b", "http.timeout_ms", 1500, 2500),
            },
        )
        self.assertEqual(center.effective("prod-a", "http.timeout_ms"), 2500)
        self.assertEqual(center.effective("prod-b", "http.timeout_ms"), 2500)
        # Untouched objects keep their old values.
        self.assertEqual(center.effective("prod-c", "http.timeout_ms"), 2000)
        self.assertEqual(center.effective("stage-a", "http.timeout_ms"), 1200)
        self.assertEqual(center.effective("lab-1", "http.timeout_ms"), 1000)

    def test_publish_consumes_the_credential_permanently(self) -> None:
        center = build()
        credential = center.approve(center.preview(group_timeout_draft(center)), reviewer="alice")
        center.publish(credential)
        self.assertEqual(credential.state, "consumed")
        with self.assertRaises(CredentialConsumedError):
            center.publish(credential)

    def test_credential_is_bound_to_each_instance_and_both_values(self) -> None:
        center = build()
        credential = center.approve(center.preview(group_timeout_draft(center)), reviewer="alice")
        self.assertEqual(
            approved_triples(credential.payload.targets),
            {
                ("prod-a", "http.timeout_ms", 1500, 2500),
                ("prod-b", "http.timeout_ms", 1500, 2500),
            },
        )
        self.assertEqual(credential.affected_instances, ["prod-a", "prod-b"])
        self.assertEqual(credential.payload.preview_id, credential.preview_id)

    def test_publish_accepts_the_signed_token(self) -> None:
        center = build()
        credential = center.approve(center.preview(group_timeout_draft(center)), reviewer="alice")
        result = center.publish(credential.token)
        self.assertTrue(result.ok)
        self.assertEqual(center.effective("prod-a", "http.timeout_ms"), 2500)

    def test_live_readers_observe_pre_publish_values_until_commit(self) -> None:
        center = build()
        live_a = center.live("prod-a")
        before_revision = live_a.revision()
        credential = center.approve(center.preview(group_timeout_draft(center)), reviewer="alice")
        self.assertEqual(live_a.get("http.timeout_ms"), 1500)
        center.publish(credential)
        self.assertEqual(live_a.get("http.timeout_ms"), 2500)
        self.assertGreater(live_a.revision(), before_revision)


class UnrelatedChangeTests(unittest.TestCase):
    def test_unrelated_layer_change_with_same_diff_publishes(self) -> None:
        center = build()
        credential = center.approve(center.preview(group_timeout_draft(center)), reviewer="alice")

        # A different key in a different layer, a different instance and a
        # different group all move concurrently.
        center.set_value("http.retries", 5, scope="instance", instance="lab-1")
        center.set_value("feature.x", True)
        center.set_value("http.timeout_ms", 900, scope="instance", instance="stage-a")
        center.set_value("http.timeout_ms", 1250, scope="group", group="staging")

        result = center.publish(credential)
        self.assertTrue(result.ok, result.message)
        self.assertEqual(
            approved_triples(result.recomputed),
            {
                ("prod-a", "http.timeout_ms", 1500, 2500),
                ("prod-b", "http.timeout_ms", 1500, 2500),
            },
        )
        # Concurrent writes survive the publish.
        self.assertEqual(center.effective("lab-1", "http.retries"), 5)
        self.assertEqual(center.effective("lab-1", "feature.x"), True)
        self.assertEqual(center.effective("stage-a", "http.timeout_ms"), 900)
        self.assertEqual(center.effective("prod-a", "feature.x"), True)
        self.assertEqual(center.layer_values("group", "staging")["http.timeout_ms"], 1250)

    def test_unrelated_key_in_the_same_layer_survives(self) -> None:
        center = build()
        credential = center.approve(center.preview(group_timeout_draft(center)), reviewer="alice")
        center.set_value("http.retries", 9, scope="group", group="prod")
        result = center.publish(credential)
        self.assertTrue(result.ok, result.message)
        self.assertEqual(center.effective("prod-a", "http.retries"), 9)
        self.assertEqual(center.effective("prod-a", "http.timeout_ms"), 2500)

    def test_moving_an_instance_without_changing_the_affected_value_publishes(self) -> None:
        center = build()
        draft = center.draft()
        draft.set("http.retries", 7)  # global key, same for every group
        credential = center.approve(center.preview(draft), reviewer="alice")

        center.move_instance("stage-a", "prod")  # group changes, value does not

        result = center.publish(credential)
        self.assertTrue(result.ok, result.message)
        self.assertEqual(center.effective("stage-a", "http.retries"), 7)
        self.assertEqual(center.group_of("stage-a"), "prod")

    def test_adding_an_unrelated_instance_does_not_block(self) -> None:
        center = build()
        draft = center.draft()
        draft.set("http.timeout_ms", 2500, scope="group", group="prod")
        credential = center.approve(center.preview(draft), reviewer="alice")
        center.register_instance("lab-2", group=None)  # not reached by the draft
        result = center.publish(credential)
        self.assertTrue(result.ok, result.message)
        self.assertEqual(center.effective("lab-2", "http.timeout_ms"), 1000)


class RefusalTests(unittest.TestCase):
    def test_new_instance_in_target_group_forces_review(self) -> None:
        center = build()
        credential = center.approve(center.preview(group_timeout_draft(center)), reviewer="alice")
        center.register_instance("prod-d", group="prod")

        result = center.publish(credential)
        self.assertFalse(result.ok)
        self.assertEqual(result.status, "rejected")
        self.assertEqual(result.review.new_instances, ["prod-d"])
        self.assertIn("prod-d", {d["instance"] for d in result.review.to_dict()["extra"]})
        # Exact objects: the three prod instances would end at 2500.
        self.assertEqual(
            approved_triples(result.recomputed),
            {
                ("prod-a", "http.timeout_ms", 1500, 2500),
                ("prod-b", "http.timeout_ms", 1500, 2500),
                ("prod-d", "http.timeout_ms", 1500, 2500),
            },
        )
        # Nothing was written, live instances still read the old values.
        for instance_id, value in (
            ("prod-a", 1500),
            ("prod-b", 1500),
            ("prod-d", 1500),
            ("prod-c", 2000),
        ):
            self.assertEqual(center.effective(instance_id, "http.timeout_ms"), value)
        # A fresh preview is supplied for re-review.
        self.assertIsNotNone(result.new_preview)
        self.assertEqual(result.new_preview.affected_instances, ["prod-a", "prod-b", "prod-d"])

    def test_new_instance_created_at_publish_time_is_not_written(self) -> None:
        center = build()
        credential = center.approve(center.preview(group_timeout_draft(center)), reviewer="alice")
        center.register_instance("prod-d", group="prod")
        center.publish(credential)
        self.assertEqual(center.effective("prod-d", "http.timeout_ms"), 1500)
        self.assertEqual(center.layer_values("group", "prod")["http.timeout_ms"], 1500)

    def test_original_value_changed_forces_review(self) -> None:
        center = build()
        credential = center.approve(center.preview(group_timeout_draft(center)), reviewer="alice")
        center.set_value("http.timeout_ms", 1600, scope="group", group="prod")

        result = center.publish(credential)
        self.assertFalse(result.ok)
        self.assertEqual(
            approved_triples(result.recomputed),
            {
                ("prod-a", "http.timeout_ms", 1600, 2500),
                ("prod-b", "http.timeout_ms", 1600, 2500),
            },
        )
        self.assertEqual(
            {d.instance_id for d in result.review.before_changed}, {"prod-a", "prod-b"}
        )
        self.assertEqual(center.effective("prod-a", "http.timeout_ms"), 1600)
        new_preview = result.new_preview
        self.assertEqual(
            {(d.instance_id, d.before, d.after) for d in new_preview.deltas},
            {("prod-a", 1600, 2500), ("prod-b", 1600, 2500)},
        )

    def test_approved_instance_dropping_out_of_scope_forces_review(self) -> None:
        center = build()
        credential = center.approve(center.preview(group_timeout_draft(center)), reviewer="alice")
        # Someone pins prod-b, so the group write no longer reaches it.
        center.set_value("http.timeout_ms", 1500, scope="instance", instance="prod-b")

        result = center.publish(credential)
        self.assertFalse(result.ok)
        self.assertIn("prod-b", result.review.removed_instances)
        self.assertEqual(center.effective("prod-b", "http.timeout_ms"), 1500)
        self.assertEqual(center.effective("prod-a", "http.timeout_ms"), 1500)

    def test_moving_an_instance_out_of_the_target_group_forces_review(self) -> None:
        center = build()
        credential = center.approve(center.preview(group_timeout_draft(center)), reviewer="alice")
        center.move_instance("prod-b", "staging")

        result = center.publish(credential)
        self.assertFalse(result.ok)
        self.assertEqual(result.review.removed_instances, ["prod-b"])
        self.assertEqual(center.effective("prod-b", "http.timeout_ms"), 1200)
        self.assertEqual(center.group_of("prod-b"), "staging")

    def test_removed_instance_forces_review_and_leaves_others_untouched(self) -> None:
        center = build()
        credential = center.approve(center.preview(group_timeout_draft(center)), reviewer="alice")
        center.unregister_instance("prod-b")

        result = center.publish(credential)
        self.assertFalse(result.ok)
        self.assertEqual(result.review.removed_instances, ["prod-b"])
        self.assertNotIn("prod-b", center.instances())
        self.assertEqual(center.effective("prod-a", "http.timeout_ms"), 1500)
        self.assertEqual(center.layer_values("group", "prod"), {"http.timeout_ms": 1500})

    def test_refusal_does_not_advance_the_catalog_revision(self) -> None:
        center = build()
        credential = center.approve(center.preview(group_timeout_draft(center)), reviewer="alice")
        center.register_instance("prod-d", group="prod")
        revision_before = center.revision
        state_before = center.to_state()

        result = center.publish(credential)
        self.assertFalse(result.ok)
        self.assertEqual(center.revision, revision_before)
        self.assertEqual(center.to_state()["layers"], state_before["layers"])
        self.assertEqual(result.revision, revision_before)

    def test_rejected_credential_cannot_be_retried(self) -> None:
        center = build()
        credential = center.approve(center.preview(group_timeout_draft(center)), reviewer="alice")
        center.register_instance("prod-d", group="prod")
        center.publish(credential)
        with self.assertRaises(CredentialConsumedError):
            center.publish(credential)

    def test_reviewed_preview_can_be_reapproved_after_the_catalog_changed(self) -> None:
        center = build()
        credential = center.approve(center.preview(group_timeout_draft(center)), reviewer="alice")
        center.register_instance("prod-d", group="prod")
        rejected = center.publish(credential)
        self.assertFalse(rejected.ok)

        # Re-approve the *new* diff, which now names prod-d as well.
        new_credential = center.approve(rejected.new_preview, reviewer="alice")
        second = center.publish(new_credential)
        self.assertTrue(second.ok, second.message)
        self.assertEqual(
            {record["instance"] for record in second.recomputed},
            {"prod-a", "prod-b", "prod-d"},
        )
        self.assertEqual(center.effective("prod-d", "http.timeout_ms"), 2500)
        # prod-c was pinned and still reads 2000.
        self.assertEqual(center.effective("prod-c", "http.timeout_ms"), 2000)

    def test_refusal_does_not_apply_any_part_of_a_multi_mutation_draft(self) -> None:
        center = build()
        draft = center.draft()
        draft.set("http.timeout_ms", 2500, scope="group", group="prod")
        draft.set("http.retries", 8, scope="group", group="staging")
        credential = center.approve(center.preview(draft), reviewer="alice")
        center.register_instance("prod-d", group="prod")

        result = center.publish(credential)
        self.assertFalse(result.ok)
        self.assertEqual(center.layer_values("group", "prod"), {"http.timeout_ms": 1500})
        self.assertEqual(center.layer_values("group", "staging"), {"http.timeout_ms": 1200})
        self.assertEqual(center.effective("stage-a", "http.retries"), 2)

    def test_rejected_publish_records_accurate_object_changes(self) -> None:
        center = build()
        credential = center.approve(center.preview(group_timeout_draft(center)), reviewer="alice")
        center.set_value("http.timeout_ms", 1600, scope="group", group="prod")
        result = center.publish(credential)

        attempts = center.publish_attempts()
        self.assertEqual(len(attempts), 1)
        entry = attempts[0]
        self.assertEqual(entry["event"], "rejected")
        self.assertEqual(entry["credential_id"], credential.credential_id)
        self.assertEqual(
            {
                (record["instance"], record["before"], record["after"])
                for record in entry["recomputed"]
            },
            {("prod-a", 1600, 2500), ("prod-b", 1600, 2500)},
        )
        self.assertEqual(
            {
                (record["instance"], record["before"], record["after"])
                for record in entry["approved"]
            },
            {("prod-a", 1500, 2500), ("prod-b", 1500, 2500)},
        )
        self.assertEqual(entry["new_preview_id"], result.new_preview.preview_id)

    def test_reviewer_must_match_credential(self) -> None:
        center = build()
        credential = center.approve(center.preview(group_timeout_draft(center)), reviewer="alice")
        with self.assertRaises(InvalidCredentialError):
            center.publish(credential, reviewer="mallory")
        self.assertEqual(center.effective("prod-a", "http.timeout_ms"), 1500)


class CredentialIntegrityTests(unittest.TestCase):
    def test_tampered_token_is_rejected(self) -> None:
        center = build()
        credential = center.approve(center.preview(group_timeout_draft(center)), reviewer="alice")
        token = credential.token
        body, signature = token.split(".", 1)
        flipped = ("A" if signature[0] != "A" else "B") + signature[1:]
        with self.assertRaises(InvalidCredentialError):
            center.publish(body + "." + flipped)

    def test_token_from_another_center_is_rejected(self) -> None:
        center = build()
        other = ConfigCenter.build(
            global_config={"http.timeout_ms": 1000, "http.retries": 2},
            instances={"prod-a": "prod"},
            clock=ManualClock("2026-06-01T09:00:00Z"),
            secret=b"a-different-secret",
        )
        credential = center.approve(center.preview(group_timeout_draft(center)), reviewer="alice")
        with self.assertRaises(InvalidCredentialError):
            other.publish(credential.token)
        self.assertEqual(other.effective("prod-a", "http.timeout_ms"), 1000)

    def test_expired_credential_is_refused(self) -> None:
        clock = ManualClock("2026-06-01T09:00:00Z")
        center = ConfigCenter.build(
            global_config={"k": 1},
            instances={"a": None},
            clock=clock,
            secret=b"s",
            credential_ttl_seconds=60,
        )
        draft = center.draft()
        draft.set("k", 2)
        credential = center.approve(center.preview(draft), reviewer="alice")
        clock.advance(61)
        with self.assertRaises(CredentialStateError):
            center.publish(credential)
        self.assertEqual(center.effective("a", "k"), 1)

    def test_approve_requires_current_catalog_when_asked(self) -> None:
        center = build()
        draft = group_timeout_draft(center)
        preview = center.preview(draft)
        center.register_instance("prod-d", group="prod")
        with self.assertRaises(PreviewStateError):
            center.approve(preview, reviewer="alice", require_current=True)
        # Without the strict flag the old preview can still be approved, and
        # publish will catch the drift.
        credential = center.approve(preview, reviewer="alice")
        self.assertFalse(center.publish(credential).ok)


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
