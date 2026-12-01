"""从 JSON 友好的普通数据构造配置。

这层适配器让配置可以来自文件、数据库或测试夹具，而不必写 Python 代码。
数据格式：

.. code-block:: json

    {
      "fields": [
        {"name": "greeting", "visible_to": ["public"],
         "expression": {"const": "hello"}},
        {"name": "flag", "visible_to": ["admin"],
         "expression": {"const": true}},
        {"name": "banner",
         "expression": {"select": {
            "condition": {"ref": "flag"},
            "if_true": {"const": "restricted"},
            "if_false": {"ref": "greeting"}}}}
      ]
    }

``expression`` 的四种形态分别对应常量、引用、拼接和条件选择。``visible_to``
省略时默认为公开组。
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Iterable, Mapping

from .errors import ConfigValidationError
from .expressions import Concat, Const, Expression, Ref, Select
from .permissions import (
    ADMIN_GROUP,
    PUBLIC_GROUPS,
    Viewer,
    admin_viewer,
    normalize_groups,
    ordinary_viewer,
)
from .preview import Config, Preview, SourceField

_EXPRESSION_KEYS = frozenset({"const", "ref", "concat", "select"})
_SELECT_KEYS = frozenset({"condition", "if_true", "if_false"})


def expression_from_data(data: Any) -> Expression:
    """把普通数据转换成 :class:`Expression`。"""

    if not isinstance(data, Mapping):
        raise ConfigValidationError(
            f"表达式必须是映射，实际是 {type(data).__name__}"
        )
    keys = frozenset(data)
    if keys == {"const"}:
        return Const(data["const"])
    if keys == {"ref"}:
        name = data["ref"]
        if not isinstance(name, str) or not name.strip():
            raise ConfigValidationError("ref 的值必须是非空字符串")
        return Ref(name)
    if keys == {"concat"}:
        parts = data["concat"]
        if not isinstance(parts, (list, tuple)):
            raise ConfigValidationError("concat 的值必须是数组")
        return Concat(*(expression_from_data(part) for part in parts))
    if keys == {"select"}:
        body = data["select"]
        if not isinstance(body, Mapping):
            raise ConfigValidationError("select 的值必须是映射")
        missing = _SELECT_KEYS - frozenset(body)
        if missing:
            raise ConfigValidationError(
                "select 缺少字段：" + ", ".join(sorted(missing))
            )
        extra = frozenset(body) - _SELECT_KEYS
        if extra:
            raise ConfigValidationError(
                "select 含未知字段：" + ", ".join(sorted(map(str, extra)))
            )
        return Select(
            expression_from_data(body["condition"]),
            expression_from_data(body["if_true"]),
            expression_from_data(body["if_false"]),
        )
    rendered = ", ".join(sorted(map(str, keys))) if keys else "<空>"
    raise ConfigValidationError(
        f"表达式必须恰好是 const / ref / concat / select 之一，实际键为 {rendered}"
    )


def source_field_from_data(data: Mapping[str, Any]) -> SourceField:
    """从普通数据构造 :class:`SourceField`。"""

    if not isinstance(data, Mapping):
        raise ConfigValidationError("源字段必须是映射")
    unknown = frozenset(data) - {"name", "expression", "visible_to"}
    if unknown:
        raise ConfigValidationError(
            "源字段含未知键：" + ", ".join(sorted(map(str, unknown)))
        )
    if "name" not in data:
        raise ConfigValidationError("源字段缺少 'name'")
    if "expression" not in data:
        raise ConfigValidationError("源字段缺少 'expression'")
    return SourceField(
        data["name"],
        expression_from_data(data["expression"]),
        visible_to=data.get("visible_to", PUBLIC_GROUPS),
    )


def config_from_data(data: Mapping[str, Any]) -> Config:
    """从普通数据构造 :class:`Config`。"""

    if not isinstance(data, Mapping):
        raise ConfigValidationError("配置必须是映射")
    unknown = frozenset(data) - {"fields"}
    if unknown:
        raise ConfigValidationError(
            "配置含未知键：" + ", ".join(sorted(map(str, unknown)))
        )
    fields = data.get("fields")
    if not isinstance(fields, (list, tuple)):
        raise ConfigValidationError("配置必须包含 fields 数组")
    return Config([source_field_from_data(item) for item in fields])


def load_config(path: str | Path) -> Config:
    """从 JSON 文件加载配置。"""

    with open(path, "r", encoding="utf-8") as handle:
        return config_from_data(json.load(handle))


def viewer_from_data(data: Mapping[str, Any] | Iterable[str] | str | Viewer) -> Viewer:
    """从名字/用户组构造查看者。

    接受 ``"public"`` 这样的组名、组名数组，或 ``{"name": ..., "groups": [...]}``。
    """

    if isinstance(data, Viewer):
        return data
    if isinstance(data, str):
        # 预置名字：admin 含公开组；public/ordinary/viewer 为普通查看者。
        # 其他名字视为一个自定义组名。
        name = data.strip()
        if name == ADMIN_GROUP:
            return admin_viewer()
        if name in {"public", "ordinary", "viewer"}:
            return ordinary_viewer(name if name != "public" else "ordinary")
        return Viewer(name="viewer", groups=name)
    if isinstance(data, Mapping):
        unknown = frozenset(data) - {"name", "groups"}
        if unknown:
            raise ConfigValidationError(
                "查看者含未知键：" + ", ".join(sorted(map(str, unknown)))
            )
        name = data.get("name", "viewer")
        return Viewer(name=name, groups=data.get("groups", PUBLIC_GROUPS))
    if isinstance(data, Iterable):
        return Viewer(name="viewer", groups=normalize_groups(data))
    raise ConfigValidationError(f"无法识别的查看者描述：{data!r}")


def preview_from_data(
    config: Config,
    viewer: Viewer,
    fields: Iterable[str] | None = None,
) -> Preview:
    """``config.preview`` 的便捷包装，``fields`` 可为任意可迭代对象。"""

    return config.preview(viewer, None if fields is None else tuple(fields))


__all__ = [
    "config_from_data",
    "expression_from_data",
    "load_config",
    "preview_from_data",
    "source_field_from_data",
    "viewer_from_data",
]
