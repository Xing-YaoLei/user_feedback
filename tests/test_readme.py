"""README 示例可直接运行（作为文档与实现的一致性检查）。"""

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


class ReadmeExampleTests(unittest.TestCase):
    def test_readme_snippet(self) -> None:
        config = Config(
            [
                SourceField("greeting", const("hello")),
                SourceField("flag", const(True), visible_to="admin"),
                SourceField(
                    "banner",
                    select(ref("flag"), const("A"), ref("greeting")),
                ),
                SourceField("footer", concat(const("bye"), const("!"))),
            ]
        )
        ordinary = config.preview(ordinary_viewer())
        self.assertTrue(ordinary["banner"].hidden)
        self.assertEqual(ordinary["footer"].value, "bye!")
        self.assertEqual(config.actual_dependencies()["banner"], frozenset({"flag"}))
        admin = config.preview(admin_viewer())
        self.assertEqual(admin["banner"].value, "A")


if __name__ == "__main__":
    unittest.main()
