"""求值：实际依赖记录、共享缓存、错误定位。"""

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
    select,
)


class DependencyRecordingTests(unittest.TestCase):
    def test_select_records_condition_and_selected_branch_only(self) -> None:
        config = Config(
            [
                SourceField("flag", const(True)),
                SourceField("chosen", const("A")),
                SourceField("other", const("B")),
                SourceField("value", select(ref("flag"), ref("chosen"), ref("other"))),
            ]
        )
        deps = config.actual_dependencies()["value"]
        self.assertEqual(deps, frozenset({"flag", "chosen"}))
        self.assertNotIn("other", deps)

    def test_select_flips_recorded_branch_when_condition_flips(self) -> None:
        config = Config(
            [
                SourceField("flag", const(False)),
                SourceField("chosen", const("A")),
                SourceField("other", const("B")),
                SourceField("value", select(ref("flag"), ref("chosen"), ref("other"))),
            ]
        )
        self.assertEqual(
            config.actual_dependencies()["value"], frozenset({"flag", "other"})
        )

    def test_concat_records_all_segments(self) -> None:
        config = Config(
            [
                SourceField("a", const("a")),
                SourceField("b", const("b")),
                SourceField("c", concat(ref("a"), const("-"), ref("b"))),
            ]
        )
        self.assertEqual(
            config.actual_dependencies()["c"], frozenset({"a", "b"})
        )

    def test_nested_dependencies_are_transitive_but_minimal(self) -> None:
        # top -> mid -> base；top 只直接引用 mid，但实际依赖还包括 base。
        config = Config(
            [
                SourceField("base", const("B")),
                SourceField("mid", concat(ref("base"), const("m"))),
                SourceField("top", concat(ref("mid"), const("t"))),
            ]
        )
        self.assertEqual(
            config.actual_dependencies()["top"], frozenset({"mid", "base"})
        )

    def test_constant_has_no_dependencies(self) -> None:
        config = Config([SourceField("only", const(1))])
        self.assertEqual(config.actual_dependencies()["only"], frozenset())

    def test_visible_preview_lists_actual_dependencies(self) -> None:
        config = Config(
            [
                SourceField("flag", const(True)),
                SourceField("chosen", const("A")),
                SourceField("other", const("B")),
                SourceField("value", select(ref("flag"), ref("chosen"), ref("other"))),
            ]
        )
        value = config.preview(ordinary_viewer())["value"]
        self.assertEqual(
            [dep.name for dep in value.dependencies], ["chosen", "flag"]
        )


class SharedIntermediateTests(unittest.TestCase):
    def test_shared_intermediate_evaluated_once(self) -> None:
        config = Config(
            [
                SourceField("base", concat(const("X"), const("Y"))),
                SourceField("left", concat(ref("base"), const("1"))),
                SourceField("right", concat(ref("base"), const("2"))),
            ]
        )
        evaluations, counts = config.evaluate()
        self.assertEqual(evaluations["left"].value, "XY1")
        self.assertEqual(evaluations["right"].value, "XY2")
        self.assertEqual(counts["base"], 1)
        self.assertEqual(counts["left"], 1)
        self.assertEqual(counts["right"], 1)

    def test_restricted_intermediate_hides_every_consumer(self) -> None:
        config = Config(
            [
                SourceField("token", const("s3cr3t"), visible_to="admin"),
                SourceField("token_copy", concat(ref("token"), const("!"))),
                SourceField("a", concat(const("a:"), ref("token_copy"))),
                SourceField("b", concat(const("b:"), ref("token_copy"))),
                SourceField("plain", const("ok")),
            ]
        )
        preview = config.preview(ordinary_viewer())
        for name in ("token", "token_copy", "a", "b"):
            self.assertTrue(preview[name].hidden, name)
        self.assertFalse(preview["plain"].hidden)
        self.assertEqual(preview["plain"].value, "ok")

        admin = config.preview(admin_viewer())
        self.assertEqual(admin["a"].value, "a:s3cr3t!")
        self.assertEqual(admin["b"].value, "b:s3cr3t!")

    def test_shared_intermediate_error_is_cached_once(self) -> None:
        config = Config(
            [
                SourceField("bad", concat(const("x"), ref("missing"))),
                SourceField("one", ref("bad")),
                SourceField("two", concat(ref("bad"), const("?") )),
            ]
        )
        evaluations, counts = config.evaluate()
        self.assertEqual(counts["bad"], 1)
        self.assertFalse(evaluations["bad"].ok)
        self.assertFalse(evaluations["one"].ok)
        self.assertFalse(evaluations["two"].ok)


class ErrorLocationTests(unittest.TestCase):
    def test_concat_reports_segment_path(self) -> None:
        config = Config(
            [SourceField("banner", concat(const("hi "), ref("missing")))]
        )
        field = config.preview(ordinary_viewer())["banner"]
        self.assertEqual(field.status.value, "error")
        self.assertIsNone(field.value)
        self.assertEqual(field.error.code.value, "unknown_reference")
        self.assertEqual(field.location.render(), "banner.concat[1].ref(missing)")
        self.assertEqual(field.name, "banner")
        self.assertEqual(field.location.field, "banner")

    def test_error_through_reference_is_rebased_to_outer_field(self) -> None:
        config = Config(
            [
                SourceField("bad", concat(const("x"), ref("missing"))),
                SourceField("outer", select(const(True), ref("bad"), const("z"))),
            ]
        )
        field = config.preview(ordinary_viewer())["outer"]
        self.assertEqual(
            field.location.render(),
            "outer.if_true.ref(bad).concat[1].ref(missing)",
        )

    def test_non_boolean_condition_reports_condition_path(self) -> None:
        config = Config(
            [SourceField("choice", select(const("nope"), const("A"), const("B")))]
        )
        field = config.preview(ordinary_viewer())["choice"]
        self.assertEqual(field.error.code.value, "non_boolean_condition")
        self.assertEqual(field.location.render(), "choice.condition")

    def test_type_error_reports_offending_segment(self) -> None:
        config = Config(
            [SourceField("joined", concat(const("ok"), const(3)))]
        )
        field = config.preview(ordinary_viewer())["joined"]
        self.assertEqual(field.error.code.value, "type_error")
        self.assertEqual(field.location.render(), "joined.concat[1]")

    def test_error_is_exposed_in_serialised_preview(self) -> None:
        config = Config([SourceField("x", ref("missing"))])
        data = config.preview(ordinary_viewer()).to_dict()
        self.assertEqual(data["fields"][0]["status"], "error")
        self.assertEqual(data["fields"][0]["error"]["location"], "x.ref(missing)")

    def test_cycle_is_reported_without_recursing_forever(self) -> None:
        config = Config(
            [
                SourceField("a", concat(const("a"), ref("b"))),
                SourceField("b", concat(const("b"), ref("a"))),
            ]
        )
        preview = config.preview(ordinary_viewer())
        self.assertEqual(preview["a"].status.value, "error")
        self.assertEqual(preview["a"].error.code.value, "cycle")
        self.assertEqual(preview["b"].status.value, "error")

    def test_cycle_involving_restricted_source_is_hidden(self) -> None:
        config = Config(
            [
                SourceField("a", ref("b")),
                SourceField("b", ref("a"), visible_to="admin"),
            ]
        )
        self.assertTrue(config.preview(ordinary_viewer())["a"].hidden)
        admin = config.preview(admin_viewer())["a"]
        self.assertEqual(admin.status.value, "error")
        self.assertEqual(admin.error.code.value, "cycle")


if __name__ == "__main__":
    unittest.main()
