"""静态分析：与分支无关的“保证依赖”。

隐藏状态必须是固定的：同一个字段不论条件取哪一支，对外形态都应一致。若隐藏
字段直接列出“实际依赖”，像

    select(ref("受限开关"), ref("left"), ref("right"))

这种“受限条件在两个公开常量之间选值”的写法，就会通过依赖列表暴露出开关的
取值（true 时列 left、false 时列 right）。

:func:`guaranteed_dependencies` 因此只返回**无论条件如何取值都一定会参与**
的源字段：

* 常量：无依赖；
* 引用：被引用字段本身，再加上它的保证依赖；
* 拼接：所有段的并集；
* 条件选择：条件表达式的保证依赖，加上两个分支保证依赖的交集。

它是对真实依赖的安全近似（只会少列，不会多列），因此用于隐藏状态的展示不会
泄露分支。
"""

from __future__ import annotations

from typing import Mapping

from .expressions import Concat, Const, Expression, Ref, Select


def guaranteed_dependencies(
    fields: Mapping[str, "SourceFieldLike"],
    name: str,
) -> frozenset[str]:
    """返回 ``name`` 对应的保证依赖集合（不含 ``name`` 自身）。"""

    if name not in fields:
        return frozenset()
    result = _expression_dependencies(
        fields[name].expression, fields, frozenset({name})
    )
    # 循环引用可能把字段自身带回来；对“依赖列表”而言自身没有意义。
    return result - {name}


def _field_dependencies(
    fields: Mapping[str, "SourceFieldLike"],
    name: str,
    seen: frozenset[str],
) -> frozenset[str]:
    if name in seen or name not in fields:
        return frozenset()
    return _expression_dependencies(
        fields[name].expression, fields, seen | {name}
    )


def _expression_dependencies(
    expression: Expression,
    fields: Mapping[str, "SourceFieldLike"],
    seen: frozenset[str],
) -> frozenset[str]:
    if isinstance(expression, Const):
        return frozenset()
    if isinstance(expression, Ref):
        return frozenset({expression.name}) | _field_dependencies(
            fields, expression.name, seen
        )
    if isinstance(expression, Concat):
        result: set[str] = set()
        for part in expression.parts:
            result |= _expression_dependencies(part, fields, seen)
        return frozenset(result)
    if isinstance(expression, Select):
        condition = _expression_dependencies(expression.condition, fields, seen)
        always = _expression_dependencies(
            expression.if_true, fields, seen
        ) & _expression_dependencies(expression.if_false, fields, seen)
        return condition | always
    raise TypeError(f"未知表达式类型 {type(expression).__name__}")


class SourceFieldLike:
    """仅用于类型标注的最小协议形状（避免循环导入）。"""

    name: str
    expression: Expression
