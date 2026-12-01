"""题面场景的端到端断言。

题面要求：通过受限条件在两个公开常量之间选值时，普通查看者读到的仍是隐藏
状态，且无关公开字段继续显示。
"""

from __future__ import annotations

import unittest

from tests.support import (
    HIDDEN,
    Config,
    SourceField,
    admin_viewer,
    const,
    ordinary_viewer,
    ref,
    select,
)


class PromptScenarioTests(unittest.TestCase):
    def setUp(self) -> None:
        self.config = Config(
            [
                SourceField("public_flag", const(True)),
                SourceField("public_left", const("LEFT")),
                SourceField("public_right", const("RIGHT")),
                SourceField("restricted_flag", const(True), visible_to="admin"),
                SourceField(
                    "hidden_choice",
                    select(
                        ref("restricted_flag"),
                        ref("public_left"),
                        ref("public_right"),
                    ),
                ),
                SourceField("unrelated", const("visible")),
            ]
        )

    def test_ordinary_viewer_hidden_for_restricted_condition(self) -> None:
        preview = self.config.preview(ordinary_viewer())
        self.assertIs(preview["hidden_choice"].value, HIDDEN)
        self.assertIs(preview["restricted_flag"].value, HIDDEN)
        self.assertTrue(preview["restricted_flag"].hidden)

    def test_unrelated_public_field_still_visible(self) -> None:
        preview = self.config.preview(ordinary_viewer())
        self.assertFalse(preview["unrelated"].hidden)
        self.assertEqual(preview["unrelated"].value, "visible")
        self.assertFalse(preview["public_left"].hidden)
        self.assertEqual(preview["public_left"].value, "LEFT")

    def test_admin_viewer_sees_the_selected_public_constant(self) -> None:
        preview = self.config.preview(admin_viewer())
        self.assertNotEqual(preview["hidden_choice"].value, HIDDEN)
        self.assertEqual(preview["hidden_choice"].value, "LEFT")

    def test_hidden_status_does_not_depend_on_branch(self) -> None:
        config = Config(
            [
                SourceField("restricted_flag", const(False), visible_to="admin"),
                SourceField("public_left", const("LEFT")),
                SourceField("public_right", const("RIGHT")),
                SourceField(
                    "hidden_choice",
                    select(
                        ref("restricted_flag"),
                        ref("public_left"),
                        ref("public_right"),
                    ),
                ),
            ]
        )
        ordered = config.preview(ordinary_viewer())
        self.assertIs(ordered["hidden_choice"].value, HIDDEN)
        self.assertEqual(ordered["hidden_choice"].to_dict()["value"], "<hidden>")


if __name__ == "__main__":
    unittest.main()
