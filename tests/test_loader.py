"""基于 JSON 数据的配置与适配器。

覆盖“数据驱动”的路径：同一份 JSON 配置可以用可控的查看者反复预览，便于
在测试或本地演示中复现题面场景。
"""

from __future__ import annotations

import json
import unittest
from pathlib import Path

from tests.support import ROOT

from config_preview import (
    Config,
    ConfigValidationError,
    HIDDEN,
    admin_viewer,
    config_from_data,
    expression_from_data,
    load_config,
    ordinary_viewer,
    preview_from_data,
    viewer_from_data,
)

FIXTURE = ROOT / "tests" / "fixtures" / "showcase.json"


class DataLoaderTests(unittest.TestCase):
    def test_each_expression_shape_round_trips(self) -> None:
        const = expression_from_data({"const": "x"})
        self.assertEqual(const.evaluate(None, ()).value, "x")  # 常量不查上下文

    def test_expression_requires_exactly_one_known_key(self) -> None:
        for bad in ({}, {"const": 1, "ref": "a"}, {"unknown": 1}):
            with self.assertRaises(ConfigValidationError):
                expression_from_data(bad)

    def test_select_requires_condition_and_both_branches(self) -> None:
        with self.assertRaises(ConfigValidationError):
            expression_from_data(
                {"select": {"condition": {"const": True}, "if_true": {"const": 1}}}
            )
        with self.assertRaises(ConfigValidationError):
            expression_from_data(
                {
                    "select": {
                        "condition": {"const": True},
                        "if_true": {"const": 1},
                        "if_false": {"const": 2},
                        "extra": 3,
                    }
                }
            )

    def test_config_rejects_unknown_and_missing_fields(self) -> None:
        with self.assertRaises(ConfigValidationError):
            config_from_data({"fields": []})
        with self.assertRaises(ConfigValidationError):
            config_from_data({"fields": [], "extra": 1})
        with self.assertRaises(ConfigValidationError):
            config_from_data(
                {"fields": [{"name": "x"}]}
            )
        with self.assertRaises(ConfigValidationError):
            config_from_data(
                {"fields": [{"name": "x", "expression": {"const": 1}, "extra": 2}]}
            )

    def test_fixture_scenario_matches_prompt(self) -> None:
        config = load_config(FIXTURE)
        ordinary = config.preview(ordinary_viewer())
        self.assertIs(ordinary["choice"].value, HIDDEN)
        self.assertEqual(ordinary.to_dict()["fields"][4]["value"], "<hidden>")
        self.assertEqual(ordinary["unrelated"].value, "plain-text")
        self.assertTrue(ordinary["summary"].hidden)
        self.assertEqual(
            config.preview(admin_viewer())["choice"].value, "restricted-a"
        )

    def test_viewer_from_data(self) -> None:
        self.assertEqual(viewer_from_data("admin").groups, frozenset({"public", "admin"}))
        self.assertEqual(viewer_from_data(["public"]).groups, frozenset({"public"}))
        self.assertEqual(
            viewer_from_data({"name": "lee", "groups": ["public"]}).name, "lee"
        )
        with self.assertRaises(ConfigValidationError):
            viewer_from_data({"name": "lee", "extra": 1})

    def test_preview_from_data_accepts_iterables(self) -> None:
        config = config_from_data(
            {"fields": [{"name": "x", "expression": {"const": "x"}}]}
        )
        preview = preview_from_data(config, ordinary_viewer(), ("x",))
        self.assertEqual([field.name for field in preview.fields], ["x"])


if __name__ == "__main__":
    unittest.main()
