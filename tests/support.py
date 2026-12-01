"""测试共用的路径设置与小型构造函数。"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from config_preview import (  # noqa: E402
    HIDDEN,
    HIDDEN_TEXT,
    Config,
    SourceField,
    admin_viewer,
    concat,
    const,
    ordinary_viewer,
    ref,
    select,
)

__all__ = [
    "ROOT",
    "HIDDEN",
    "HIDDEN_TEXT",
    "Config",
    "SourceField",
    "admin_viewer",
    "concat",
    "const",
    "ordinary_viewer",
    "ref",
    "select",
]
