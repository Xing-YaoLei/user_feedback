"""Layer precedence and effective-value resolution."""

from __future__ import annotations

import unittest

from configcenter import ConfigCenter, ManualClock
from configcenter.errors import (
    InstanceNotFoundError,
    InvalidMutationError,
    InvalidValueError,
)


def center_with_layers() -> ConfigCenter:
    return ConfigCenter.build(
        global_config={
            "http.timeout_ms": 1000,
            "http.retries": 2,
            "feature.checkout": False,
        },
        groups={
            "prod": {"http.timeout_ms": 1500},
            "staging": {"http.timeout_ms": 1200, "http.retries": 4},
        },
        instances={
            "prod-a": "prod",
            "prod-b": "prod",
            "stage-a": "staging",
            "lab-1": None,
        },
        clock=ManualClock("2026-05-01T00:00:00Z"),
        secret=b"test-secret",
    )


class PrecedenceTests(unittest.TestCase):
    def setUp(self) -> None:
        self.center = center_with_layers()

    def test_instance_beats_group_beats_global(self) -> None:
        self.center.set_value("http.timeout_ms", 2000, scope="instance", instance="prod-a")
        self.assertEqual(self.center.effective("prod-a", "http.timeout_ms"), 2000)
        self.assertEqual(self.center.effective("prod-b", "http.timeout_ms"), 1500)
        self.assertEqual(self.center.effective("stage-a", "http.timeout_ms"), 1200)
        self.assertEqual(self.center.effective("lab-1", "http.timeout_ms"), 1000)

    def test_winning_layer_is_reported(self) -> None:
        self.center.set_value("http.timeout_ms", 2000, scope="instance", instance="prod-a")
        found, value, scope = self.center.effective_with_source("prod-a", "http.timeout_ms")
        self.assertTrue(found)
        self.assertEqual(value, 2000)
        self.assertEqual(scope, "instance")

        found, value, scope = self.center.effective_with_source("prod-b", "http.timeout_ms")
        self.assertEqual((found, value, scope), (True, 1500, "group"))

        found, value, scope = self.center.effective_with_source("lab-1", "http.timeout_ms")
        self.assertEqual((found, value, scope), (True, 1000, "global"))

    def test_ungrouped_instance_skips_group_layer(self) -> None:
        # staging defines retries=4, but lab-1 is not in staging.
        self.assertEqual(self.center.effective("stage-a", "http.retries"), 4)
        self.assertEqual(self.center.effective("lab-1", "http.retries"), 2)

    def test_missing_key_uses_default(self) -> None:
        self.assertEqual(self.center.effective("prod-a", "no.such.key", default="fallback"), "fallback")
        found, value, scope = self.center.effective_with_source("prod-a", "no.such.key")
        self.assertEqual((found, value, scope), (False, None, None))

    def test_deleting_override_reveals_lower_layer(self) -> None:
        self.center.delete_value("http.timeout_ms", scope="group", group="prod")
        self.assertEqual(self.center.effective("prod-a", "http.timeout_ms"), 1000)
        self.assertEqual(self.center.effective("prod-b", "http.timeout_ms"), 1000)

    def test_empty_layer_does_not_shadow(self) -> None:
        # Creating an unrelated override for prod must not hide global keys.
        self.center.set_value("http.retries", 7, scope="group", group="prod")
        self.assertEqual(self.center.effective("prod-a", "http.timeout_ms"), 1500)
        self.assertEqual(self.center.effective("prod-a", "http.retries"), 7)
        self.assertEqual(self.center.effective("prod-a", "feature.checkout"), False)

    def test_values_are_compared_by_json_type(self) -> None:
        self.center.set_value("flag", 1)
        self.center.set_value("flag", True, scope="instance", instance="prod-a")
        self.assertIs(self.center.effective("prod-a", "flag"), True)
        self.assertEqual(self.center.effective("prod-b", "flag"), 1)

    def test_effective_all_merges_layers(self) -> None:
        values = self.center.effective_all("prod-a")
        self.assertEqual(
            values,
            {
                "http.timeout_ms": 1500,
                "http.retries": 2,
                "feature.checkout": False,
            },
        )

    def test_unknown_instance_is_rejected(self) -> None:
        with self.assertRaises(InstanceNotFoundError):
            self.center.effective("ghost", "http.timeout_ms")
        with self.assertRaises(InstanceNotFoundError):
            self.center.live("ghost")

    def test_mismatched_scope_arguments_are_rejected(self) -> None:
        with self.assertRaises(InvalidMutationError):
            self.center.set_value("k", 1, scope="group")
        with self.assertRaises(InvalidMutationError):
            self.center.set_value("k", 1, scope="instance")
        with self.assertRaises(InvalidMutationError):
            self.center.set_value("k", 1, scope="global", group="prod")

    def test_non_json_values_are_rejected(self) -> None:
        with self.assertRaises(InvalidValueError):
            self.center.set_value("bad", object())
        with self.assertRaises(InvalidValueError):
            self.center.set_value("bad", {1: "non-string key"})
        with self.assertRaises(InvalidValueError):
            self.center.set_value("bad", float("nan"))

    def test_values_are_copied_on_write_and_read(self) -> None:
        payload = {"nested": [1, 2]}
        self.center.set_value("structured", payload)
        payload["nested"].append(3)
        self.assertEqual(self.center.effective("prod-a", "structured"), {"nested": [1, 2]})
        read_back = self.center.effective("prod-a", "structured")
        read_back["nested"].append(99)
        self.assertEqual(self.center.effective("prod-a", "structured"), {"nested": [1, 2]})

    def test_live_reader_sees_committed_values(self) -> None:
        live = self.center.live("prod-a")
        self.assertEqual(live.get("http.timeout_ms"), 1500)
        self.center.set_value("http.timeout_ms", 1750, scope="instance", instance="prod-a")
        self.assertEqual(live.get("http.timeout_ms"), 1750)
        self.assertEqual(live.all()["http.timeout_ms"], 1750)


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
