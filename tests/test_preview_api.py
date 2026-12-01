"""查看者模型与自定义权限级别。"""

from __future__ import annotations

import unittest

from tests.support import (
    Config,
    SourceField,
    admin_viewer,
    concat,
    const,
    ordinary_viewer,
    ref,
)

from config_preview import Viewer


class ViewerTests(unittest.TestCase):
    def test_ordinary_viewer_only_has_public_group(self) -> None:
        viewer = ordinary_viewer()
        self.assertEqual(viewer.groups, frozenset({"public"}))
        self.assertFalse(viewer.can_see(frozenset({"admin"})))
        self.assertTrue(viewer.can_see(frozenset({"public"})))

    def test_admin_viewer_has_both_groups(self) -> None:
        viewer = admin_viewer()
        self.assertEqual(viewer.groups, frozenset({"public", "admin"}))
        self.assertTrue(viewer.can_see(frozenset({"public"})))
        self.assertTrue(viewer.can_see(frozenset({"admin"})))

    def test_unknown_groups_are_rejected(self) -> None:
        with self.assertRaises(ValueError):
            Viewer("x", groups="")
        with self.assertRaises(ValueError):
            Viewer("", groups="public")
        with self.assertRaises(ValueError):
            Viewer("x", groups=[""])

    def test_custom_permission_level(self) -> None:
        config = Config(
            [
                SourceField("audit", const("audit-log"), visible_to="auditors"),
                SourceField(
                    "audit_copy", concat(ref("audit"), const("!")), visible_to="public"
                ),
                SourceField("public_note", const("ok")),
            ]
        )

        def preview_for(groups: list[str], name: str = "viewer"):
            return config.preview(Viewer(name=name, groups=groups))

        lean = preview_for(["public"])
        self.assertTrue(lean["audit"].hidden)
        self.assertTrue(lean["audit_copy"].hidden)
        self.assertFalse(lean["public_note"].hidden)

        auditor = preview_for(["public", "auditors"], name="auditor")
        self.assertFalse(auditor["audit"].hidden)
        self.assertEqual(auditor["audit_copy"].value, "audit-log!")

    def test_viewer_intersection_with_multiple_groups(self) -> None:
        viewer = Viewer(name="mixed", groups=["team-a", "team-b"])
        self.assertTrue(viewer.can_see(frozenset({"team-b"})))
        self.assertFalse(viewer.can_see(frozenset({"team-c"})))


class PreviewApiTests(unittest.TestCase):
    def setUp(self) -> None:
        self.config = Config(
            [
                SourceField("token", const("s3cr3t"), visible_to="admin"),
                SourceField("derived", concat(const("t="), ref("token"))),
                SourceField("plain", const("plain")),
            ]
        )

    def test_preview_only_requested_fields(self) -> None:
        preview = self.config.preview(ordinary_viewer(), ["plain", "derived"])
        self.assertEqual([field.name for field in preview.fields], ["plain", "derived"])

    def test_preview_rejects_unknown_and_duplicate_fields(self) -> None:
        with self.assertRaises(Exception):
            self.config.preview(ordinary_viewer(), ["nope"])
        with self.assertRaises(Exception):
            self.config.preview(ordinary_viewer(), ["plain", "plain"])
        with self.assertRaises(Exception):
            self.config.preview(ordinary_viewer(), [])

    def test_restricted_dependency_name_never_listed(self) -> None:
        preview = self.config.preview(ordinary_viewer())
        listed = {dep.name for dep in preview["derived"].dependencies}
        self.assertNotIn("token", listed)

    def test_admin_sees_restricted_dependency(self) -> None:
        preview = self.config.preview(admin_viewer())
        listed = {dep.name for dep in preview["derived"].dependencies}
        self.assertIn("token", listed)

    def test_serialised_preview_is_json_safe(self) -> None:
        import json

        data = self.config.preview(ordinary_viewer()).to_dict()
        encoded = json.dumps(data, ensure_ascii=False)
        self.assertIn('"value": "<hidden>"', encoded)

    def test_error_location_visible_when_all_sources_visible(self) -> None:
        config = Config(
            [SourceField("broken", concat(const("x"), ref("missing")))]
        )
        field = config.preview(ordinary_viewer())["broken"]
        self.assertEqual(field.status.value, "error")
        self.assertEqual(field.location.field, "broken")
        self.assertEqual(field.error_message, "未定义的源字段 'missing'")

    def test_error_hidden_when_restricted_source_involved(self) -> None:
        config = Config(
            [
                SourceField("gate", const(False), visible_to="admin"),
                SourceField(
                    "broken",
                    concat(const("x"), ref("gate")),
                ),
                SourceField("gate_broken", ref("gate")),
            ]
        )
        # gate_broken 依赖受限 gate 但本身不报错；broken 只是普通拼接。
        preview = config.preview(ordinary_viewer())
        self.assertTrue(preview["gate_broken"].hidden)

        # 受限值导致的错误（通过受限分支）也必须是普通隐藏形态。
        error_config = Config(
            [
                SourceField("flag", const(True), visible_to="admin"),
                SourceField(
                    "boom", concat(ref("flag"), const(1))
                ),
            ]
        )
        hidden_field = error_config.preview(ordinary_viewer())["boom"]
        self.assertTrue(hidden_field.hidden)
        self.assertIsNone(hidden_field.error)
        self.assertIsNone(hidden_field.location)

        admin_field = error_config.preview(admin_viewer())["boom"]
        self.assertEqual(admin_field.status.value, "error")
        self.assertEqual(admin_field.error.code.value, "type_error")

    def test_hidden_fields_are_indistinguishable(self) -> None:
        hidden_a = self.config.preview(ordinary_viewer())["token"].to_dict()
        hidden_b = self.config.preview(ordinary_viewer())["derived"].to_dict()
        self.assertEqual(hidden_a["value"], hidden_b["value"])
        self.assertIsNone(hidden_a["error"])
        self.assertIsNone(hidden_b["error"])


if __name__ == "__main__":
    unittest.main()
