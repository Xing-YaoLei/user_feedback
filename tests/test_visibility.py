"""可见性规则：只有全部实际依赖都可见时值才显示。"""

from __future__ import annotations

import unittest

from tests.support import (
    Config,
    HIDDEN,
    SourceField,
    admin_viewer,
    concat,
    const,
    ordinary_viewer,
    ref,
    select,
)


class VisibilityRuleTests(unittest.TestCase):
    def test_public_constant_is_visible_to_ordinary_viewer(self) -> None:
        config = Config([SourceField("greeting", const("hello"))])
        field = config.preview(ordinary_viewer())["greeting"]
        self.assertFalse(field.hidden)
        self.assertEqual(field.value, "hello")

    def test_restricted_source_itself_is_hidden(self) -> None:
        config = Config(
            [SourceField("token", const("s3cr3t"), visible_to="admin")]
        )
        preview = config.preview(ordinary_viewer())
        self.assertTrue(preview["token"].hidden)
        self.assertIs(preview["token"].value, HIDDEN)
        self.assertEqual(preview.to_dict()["fields"][0]["value"], "<hidden>")

    def test_public_field_depending_on_restricted_source_is_hidden(self) -> None:
        config = Config(
            [
                SourceField("token", const("s3cr3t"), visible_to="admin"),
                SourceField("derived", concat(const("token="), ref("token"))),
            ]
        )
        preview = config.preview(ordinary_viewer())
        self.assertTrue(preview["derived"].hidden)
        self.assertIs(preview["derived"].value, HIDDEN)

    def test_admin_sees_the_same_derived_value(self) -> None:
        config = Config(
            [
                SourceField("token", const("s3cr3t"), visible_to="admin"),
                SourceField("derived", concat(const("token="), ref("token"))),
            ]
        )
        field = config.preview(admin_viewer())["derived"]
        self.assertFalse(field.hidden)
        self.assertEqual(field.value, "token=s3cr3t")

    def test_transitive_dependency_counts(self) -> None:
        # visible_mid 公开，但它依赖受限 token；因此上层也必须隐藏。
        config = Config(
            [
                SourceField("token", const("s3cr3t"), visible_to="admin"),
                SourceField("visible_mid", concat(const("["), ref("token"))),
                SourceField("top", concat(ref("visible_mid"), const("]"))),
            ]
        )
        preview = config.preview(ordinary_viewer())
        self.assertTrue(preview["visible_mid"].hidden)
        self.assertTrue(preview["top"].hidden)

    def test_unrelated_public_fields_stay_visible(self) -> None:
        config = Config(
            [
                SourceField("token", const("s3cr3t"), visible_to="admin"),
                SourceField("banner", concat(const("hi")), visible_to="public"),
                SourceField("unrelated", const("plain")),
            ]
        )
        preview = config.preview(ordinary_viewer())
        self.assertTrue(preview["token"].hidden)
        self.assertFalse(preview["banner"].hidden)
        self.assertEqual(preview["banner"].value, "hi")
        self.assertFalse(preview["unrelated"].hidden)


class SelectRestrictedConditionTests(unittest.TestCase):
    """受限条件在两种分支下都隐藏结果，不泄露选中了哪一支。"""

    def _config(self, flag: bool) -> Config:
        return Config(
            [
                SourceField("flag", const(flag), visible_to="admin"),
                SourceField("left", const("LEFT")),  # 公开常量
                SourceField("right", const("RIGHT")),  # 公开常量
                SourceField(
                    "choice",
                    select(ref("flag"), ref("left"), ref("right")),
                ),
            ]
        )

    def test_ordinary_viewer_gets_hidden_for_true_branch(self) -> None:
        preview = self._config(True).preview(ordinary_viewer())
        self.assertTrue(preview["choice"].hidden)
        self.assertIs(preview["choice"].value, HIDDEN)
        # 两个公开常量本身仍可见，但不动摇 choice 的隐藏。
        self.assertFalse(preview["left"].hidden)
        self.assertFalse(preview["right"].hidden)

    def test_ordinary_viewer_gets_hidden_for_false_branch(self) -> None:
        preview = self._config(False).preview(ordinary_viewer())
        self.assertTrue(preview["choice"].hidden)
        self.assertIs(preview["choice"].value, HIDDEN)

    def test_hidden_shape_identical_across_branches(self) -> None:
        true_preview = self._config(True).preview(ordinary_viewer())
        false_preview = self._config(False).preview(ordinary_viewer())
        # 同一字段在两种分支下对外必须完全一致。
        self.assertEqual(
            true_preview["choice"].to_dict(),
            false_preview["choice"].to_dict(),
        )

    def test_admin_viewer_sees_the_selected_constant(self) -> None:
        self.assertEqual(
            self._config(True).preview(admin_viewer())["choice"].value, "LEFT"
        )
        self.assertEqual(
            self._config(False).preview(admin_viewer())["choice"].value, "RIGHT"
        )

    def test_public_condition_selects_public_constants(self) -> None:
        config = Config(
            [
                SourceField("flag", const(True)),
                SourceField("left", const("LEFT")),
                SourceField("right", const("RIGHT")),
                SourceField("choice", select(ref("flag"), ref("left"), ref("right"))),
            ]
        )
        self.assertEqual(config.preview(ordinary_viewer())["choice"].value, "LEFT")

    def test_unselected_restricted_branch_does_not_hide(self) -> None:
        # 条件是公开的、选中公开分支；未选中的受限分支不计入依赖。
        config = Config(
            [
                SourceField("flag", const(True)),
                SourceField("secret", const("SECRET"), visible_to="admin"),
                SourceField(
                    "choice",
                    select(ref("flag"), const("PUBLIC"), ref("secret")),
                ),
            ]
        )
        preview = config.preview(ordinary_viewer())
        self.assertEqual(preview["choice"].value, "PUBLIC")
        self.assertFalse(preview["choice"].hidden)


if __name__ == "__main__":
    unittest.main()
