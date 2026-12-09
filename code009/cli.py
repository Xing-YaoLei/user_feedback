#!/opt/homebrew/bin/python3
"""CODE-009 命令行入口。

用法：

    python3 code009/cli.py <输入.json> [--out 输出.json] [--compact]
    python3 code009/cli.py -            # 从标准输入读 JSON
    python3 sample/rounds.py 9 contrast | python3 code009/cli.py -

输入既可以是 samples.py 第 9 号产出的行列表（基础复核），也可以是
rounds.py 第 9 号产出的 {"k", "rows", "focus"} 对象（扩展命名复核）。
输出为一份完整、JSON 可序列化的复核结果；不带 --out 时打印到标准输出。
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

# 允许直接以 `python3 code009/cli.py` 运行：把仓库根目录（code009 的父目录）
# 加入 sys.path，以便 `import code009`。
_ROOT = Path(__file__).resolve().parent.parent
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

from code009.core import analyze  # noqa: E402


def load_input(path: str) -> object:
    if path == "-":
        text = sys.stdin.read()
    else:
        text = Path(path).read_text(encoding="utf-8")
    return json.loads(text)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="CODE-009 簇名复核组件")
    ap.add_argument("input", help="输入 JSON 文件路径；- 表示标准输入")
    ap.add_argument("--out", help="把结果写入该文件（默认打印到 stdout）")
    ap.add_argument("--compact", action="store_true", help="紧凑 JSON（无空格）")
    args = ap.parse_args(argv)

    payload = load_input(args.input)
    result = analyze(payload)
    text = json.dumps(result, ensure_ascii=False,
                       separators=(",", ":") if args.compact else (",", ": "),
                       indent=None if args.compact else 2)
    if args.out:
        Path(args.out).write_text(text + "\n", encoding="utf-8")
    else:
        sys.stdout.write(text + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
