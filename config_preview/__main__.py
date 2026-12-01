"""命令行入口：预览一份 JSON 配置。

用法::

    python3 -m config_preview --config tests/fixtures/showcase.json \
        --viewer ordinary --fields choice summary
    python3 -m config_preview --config config.json --viewer admin --json
"""

from __future__ import annotations

import argparse
import json

from .loader import load_config, viewer_from_data


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python3 -m config_preview",
        description="按查看者可见范围预览配置字段。",
    )
    parser.add_argument("--config", required=True, help="JSON 配置文件路径")
    parser.add_argument(
        "--viewer",
        default="public",
        help='查看者描述：组名（"public"/"admin"）或 JSON，如 {"name":"lee","groups":["public"]}',
    )
    parser.add_argument("--fields", nargs="*", default=None, help="只预览这些字段")
    parser.add_argument("--json", action="store_true", help="输出 JSON")
    return parser


def parse_viewer(text: str):
    text = text.strip()
    if text.startswith("{"):
        return viewer_from_data(json.loads(text))
    return viewer_from_data(text)


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    config = load_config(args.config)
    viewer = parse_viewer(args.viewer)
    preview = config.preview(viewer, args.fields)

    if args.json:
        print(json.dumps(preview.to_dict(), ensure_ascii=False, indent=2))
        return 0

    for field in preview.fields:
        if field.status.value == "visible":
            print(f"{field.name}: {field.value!r}")
        elif field.status.value == "hidden":
            print(f"{field.name}: <hidden>")
        else:
            error = field.error
            location = error.location.render() if error else "?"
            print(f"{field.name}: ERROR {error.code.value if error else '?'} at {location}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
