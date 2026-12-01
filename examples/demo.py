"""演示脚本：一份配置、两种查看权限。

运行::

    python3 examples/demo.py
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from config_preview import (  # noqa: E402
    Config,
    SourceField,
    admin_viewer,
    concat,
    const,
    ordinary_viewer,
    ref,
    select,
)


def build_config() -> Config:
    return Config(
        [
            # 公开常量
            SourceField("greeting", const("welcome")),
            # 受限开关：决定后面选哪一支
            SourceField("show_internal", const(True), visible_to="admin"),
            # 两个公开常量
            SourceField("public_a", const("A")),
            SourceField("public_b", const("B")),
            # 用受限条件在两个公开常量之间选值
            SourceField(
                "selected_banner",
                select(ref("show_internal"), ref("public_a"), ref("public_b")),
            ),
            # 受限源 + 由它派生的字段；中间值被两个字段共享
            SourceField("internal_token", const("tok-42"), visible_to="admin"),
            SourceField("token_copy", concat(ref("internal_token"), const("!")), visible_to="public"),
            SourceField("summary_one", concat(const("1:"), ref("token_copy"))),
            SourceField("summary_two", concat(const("2:"), ref("token_copy"))),
            # 无关公开字段
            SourceField("footer", const("plain-footer")),
        ]
    )


def main() -> None:
    config = build_config()
    for viewer in (ordinary_viewer(), admin_viewer()):
        print(f"=== 查看者 {viewer.name}（组 {sorted(viewer.groups)}） ===")
        print(json.dumps(config.preview(viewer).to_dict(), ensure_ascii=False, indent=2))
    print("=== 服务端记录的实际依赖（不按查看者过滤） ===")
    for name, deps in config.actual_dependencies().items():
        print(f"{name}: {sorted(deps)}")
    print("=== 共享中间值的执行次数 ===")
    print(config.evaluate()[1])


if __name__ == "__main__":
    main()
