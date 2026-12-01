"""Durable adapter, clock control and demo coverage."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from configcenter import (
    ConfigCenter,
    JsonStateStore,
    ManualClock,
    describe_result,
)
from configcenter.demo import build_demo_center
from configcenter.errors import ConfigCenterError, CredentialConsumedError


class ClockTests(unittest.TestCase):
    def test_manual_clock_is_deterministic_and_tz_aware(self) -> None:
        clock = ManualClock("2026-01-02T03:04:05Z")
        self.assertEqual(clock().isoformat(), "2026-01-02T03:04:05+00:00")
        clock.advance(90)
        self.assertEqual(clock.now().isoformat(), "2026-01-02T03:05:35+00:00")

    def test_naive_timestamp_is_treated_as_utc(self) -> None:
        clock = ManualClock("2026-01-02T03:04:05")
        self.assertEqual(clock().utcoffset().total_seconds(), 0)

    def test_timestamps_in_credentials_use_the_injected_clock(self) -> None:
        clock = ManualClock("2026-04-05T06:07:08Z")
        center = ConfigCenter.build(
            global_config={"k": 1}, instances={"a": None}, clock=clock, secret=b"s"
        )
        draft = center.draft()
        draft.set("k", 2)
        credential = center.approve(center.preview(draft), reviewer="alice")
        self.assertEqual(
            credential.payload.issued_at, "2026-04-05T06:07:08.000000Z"
        )


class StateStoreTests(unittest.TestCase):
    def test_roundtrip_preserves_layers_directory_and_revision(self) -> None:
        center = ConfigCenter.build(
            global_config={"k": 1, "nested": {"a": [1, 2]}},
            groups={"prod": {"k": 2}},
            instances={"a": "prod", "b": None},
            clock=ManualClock("2026-01-01T00:00:00Z"),
            secret=b"state",
        )
        center.set_value("k", 3, scope="instance", instance="a")
        with tempfile.TemporaryDirectory() as tmp:
            store = JsonStateStore(Path(tmp) / "state.json")
            store.save(center)
            restored = store.load(clock=ManualClock("2026-01-01T00:00:00Z"), secret=b"state")

        self.assertEqual(restored.revision, center.revision)
        self.assertEqual(restored.instances(), center.instances())
        self.assertEqual(restored.effective("a", "k"), 3)
        self.assertEqual(restored.effective("b", "k"), 1)  # ungrouped -> global
        self.assertEqual(restored.effective("b", "nested"), {"a": [1, 2]})
        self.assertEqual(restored.layer_values("global", None), {"k": 1, "nested": {"a": [1, 2]}})

    def test_credential_publishes_after_state_reload(self) -> None:
        clock = ManualClock("2026-01-01T00:00:00Z")
        center = ConfigCenter.build(
            global_config={"k": 1},
            groups={"prod": {"k": 2}},
            instances={"a": "prod", "b": "prod"},
            clock=clock,
            secret=b"durable",
        )
        draft = center.draft()
        draft.set("k", 5, scope="group", group="prod")
        credential = center.approve(center.preview(draft), reviewer="alice")
        token = credential.token

        with tempfile.TemporaryDirectory() as tmp:
            store = JsonStateStore(Path(tmp) / "nested" / "state.json")
            store.save(center)
            ## A separate process would rebuild from disk and the signed token.
            reloaded = store.load(clock=clock, secret=b"durable")
            result = reloaded.publish(token)

        self.assertTrue(result.ok, result.message)
        self.assertEqual(reloaded.effective("a", "k"), 5)
        with self.assertRaises(CredentialConsumedError):
            reloaded.publish(token)

    def test_spent_credential_stays_spent_across_reload(self) -> None:
        clock = ManualClock("2026-01-01T00:00:00Z")
        center = ConfigCenter.build(
            global_config={"k": 1}, instances={"a": None}, clock=clock, secret=b"x"
        )
        draft = center.draft()
        draft.set("k", 2)
        credential = center.approve(center.preview(draft), reviewer="alice")
        token = credential.token
        center.publish(token)

        restored = ConfigCenter.from_state(center.to_state(), clock=clock, secret=b"x")
        with self.assertRaises(CredentialConsumedError):
            restored.publish(token)
        self.assertEqual(restored.effective("a", "k"), 2)

    def test_unknown_state_format_is_rejected(self) -> None:
        with self.assertRaises(ConfigCenterError):
            ConfigCenter.from_state({"format": "something-else"})


class DemoAndHelperTests(unittest.TestCase):
    def test_demo_center_publishes_a_reviewed_change(self) -> None:
        center = build_demo_center()
        self.assertEqual(center.effective("prod-c", "http.timeout_ms"), 2000)
        draft = center.draft(description="demo")
        draft.set("http.timeout_ms", 2500, scope="group", group="prod")
        preview = center.preview(draft)
        self.assertEqual(preview.affected_instances, ["prod-a", "prod-b"])
        credential = center.approve(preview, reviewer="demo")
        center.set_value("http.retries", 5, scope="instance", instance="lab-1")
        result = center.publish(credential)
        self.assertTrue(result.ok, result.message)
        lines = describe_result(result)
        self.assertEqual(lines[0], "published: published")
        self.assertEqual(len(lines), 3)

    def test_describe_result_explains_a_refusal(self) -> None:
        center = ConfigCenter.build(
            global_config={"k": 1},
            groups={"g": {}},
            instances={"a": "g"},
            clock=ManualClock("2026-01-01T00:00:00Z"),
            secret=b"y",
        )
        draft = center.draft()
        draft.set("k", 2)
        credential = center.approve(center.preview(draft), reviewer="alice")
        center.register_instance("b", group=None)
        result = center.publish(credential)
        self.assertFalse(result.ok)
        lines = describe_result(result)
        self.assertTrue(lines[0].startswith("rejected:"))
        self.assertTrue(any("newly affected" in line for line in lines))

    def test_audit_log_is_a_defensive_copy(self) -> None:
        center = build_demo_center()
        draft = center.draft()
        draft.set("http.timeout_ms", 2500, scope="group", group="prod")
        center.approve(center.preview(draft), reviewer="alice")
        log = center.audit_log()
        log.clear()
        self.assertEqual(len(center.audit_log()), 1)

    def test_to_state_is_json_serialisable(self) -> None:
        center = build_demo_center()
        text = json.dumps(center.to_state(), sort_keys=True)
        self.assertIn("configcenter-state/1", text)


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
