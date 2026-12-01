"""源字段求值：表达式 DSL、求值结果与共享缓存。

支持的表达式：

* :class:`Const` —— 常量；
* :class:`Ref` —— 引用另一个命名源字段；
* :class:`Concat` —— 字符串拼接；
* :class:`Select` —— 按布尔条件选值。

求值返回 :class:`Evaluation`，其中 ``dependencies`` 是这个值**实际**依赖
的源字段集合（传递闭包）。只有真正参与求值的节点才会被记录：

* ``Concat`` 记录所有参与拼接的段；
* ``Select`` 总是记录条件，只记录被选中的分支，未选中的分支不算依赖。

一次求值共享一个 :class:`_Session`：每个源字段最多真正求值一次，且成功、
失败结果都会缓存。失败结果缓存的是相对于该源字段自身的错误路径，被其他
字段引用时会 :meth:`EvalError.rebased` 到引用者的表达式路径上，因此错误
位置始终指向最外层预览字段。表达式没有行号，所以位置形如
``banner.concat[1]`` 或 ``theme.condition.ref(secret_toggle)``。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Iterable, Mapping

from .errors import ErrorCode, ErrorLocation, EvalError


@dataclass(frozen=True, slots=True)
class Evaluation:
    """一个表达式的求值结果。"""

    value: Any = None
    dependencies: frozenset[str] = frozenset()
    error: EvalError | None = None

    @property
    def ok(self) -> bool:
        return self.error is None


class Expression:
    """表达式基类。"""

    __slots__ = ()

    def evaluate(self, context: "EvalContext", path: tuple[str, ...]) -> Evaluation:
        raise NotImplementedError

    def to_dict(self) -> dict[str, object]:
        raise NotImplementedError


def ensure_expression(value: Expression, *, kind: str = "表达式") -> Expression:
    if not isinstance(value, Expression):
        raise TypeError(f"{kind}必须是 Expression，实际是 {type(value).__name__}")
    return value


@dataclass(frozen=True, slots=True)
class Const(Expression):
    """常量表达式。"""

    value: Any

    def evaluate(self, context: "EvalContext", path: tuple[str, ...]) -> Evaluation:
        return Evaluation(value=self.value)

    def to_dict(self) -> dict[str, object]:
        return {"const": self.value}


@dataclass(frozen=True, slots=True)
class Ref(Expression):
    """引用另一个命名源字段。"""

    name: str

    def __post_init__(self) -> None:
        if not isinstance(self.name, str) or not self.name.strip():
            raise ValueError("引用名必须是非空字符串")

    def evaluate(self, context: "EvalContext", path: tuple[str, ...]) -> Evaluation:
        result = context.evaluate_named(self.name, path + (f"ref({self.name})",))
        if result.error is not None:
            return result
        return Evaluation(
            value=result.value,
            dependencies=result.dependencies | {self.name},
        )

    def to_dict(self) -> dict[str, object]:
        return {"ref": self.name}


@dataclass(frozen=True, slots=True)
class Concat(Expression):
    """字符串拼接；所有段都必须是字符串。"""

    parts: tuple[Expression, ...]

    def __init__(self, *parts: Expression) -> None:
        object.__setattr__(
            self, "parts", tuple(ensure_expression(part, kind="拼接段") for part in parts)
        )

    def evaluate(self, context: "EvalContext", path: tuple[str, ...]) -> Evaluation:
        pieces: list[str] = []
        dependencies: set[str] = set()
        for index, part in enumerate(self.parts):
            part_path = path + (f"concat[{index}]",)
            result = part.evaluate(context, part_path)
            if result.error is not None:
                return Evaluation(error=result.error.with_sources(dependencies))
            if not isinstance(result.value, str):
                return Evaluation(
                    error=EvalError(
                        ErrorCode.TYPE_ERROR,
                        ErrorLocation(context.field, part_path),
                        "拼接段必须是字符串",
                        frozenset(dependencies) | result.dependencies,
                    )
                )
            pieces.append(result.value)
            dependencies |= result.dependencies
        return Evaluation(value="".join(pieces), dependencies=frozenset(dependencies))

    def to_dict(self) -> dict[str, object]:
        return {"concat": [part.to_dict() for part in self.parts]}


@dataclass(frozen=True, slots=True)
class Select(Expression):
    """按布尔条件在两个表达式中选值。"""

    condition: Expression
    if_true: Expression
    if_false: Expression

    def __init__(
        self,
        condition: Expression,
        if_true: Expression,
        if_false: Expression,
    ) -> None:
        object.__setattr__(self, "condition", ensure_expression(condition, kind="条件"))
        object.__setattr__(self, "if_true", ensure_expression(if_true, kind="真分支"))
        object.__setattr__(self, "if_false", ensure_expression(if_false, kind="假分支"))

    def evaluate(self, context: "EvalContext", path: tuple[str, ...]) -> Evaluation:
        condition_path = path + ("condition",)
        condition = self.condition.evaluate(context, condition_path)
        if condition.error is not None:
            return Evaluation(error=condition.error)
        if not isinstance(condition.value, bool):
            return Evaluation(
                error=EvalError(
                    ErrorCode.NON_BOOLEAN_CONDITION,
                    ErrorLocation(context.field, condition_path),
                    "select 条件必须是布尔值",
                    condition.dependencies,
                )
            )
        is_true = condition.value
        label, branch = (
            ("if_true", self.if_true) if is_true else ("if_false", self.if_false)
        )
        branch_result = branch.evaluate(context, path + (label,))
        if branch_result.error is not None:
            return Evaluation(
                error=branch_result.error.with_sources(condition.dependencies)
            )
        # 条件总是依赖；未选中的分支不依赖。
        return Evaluation(
            value=branch_result.value,
            dependencies=condition.dependencies | branch_result.dependencies,
        )

    def to_dict(self) -> dict[str, object]:
        return {
            "select": {
                "condition": self.condition.to_dict(),
                "if_true": self.if_true.to_dict(),
                "if_false": self.if_false.to_dict(),
            }
        }


class _Session:
    """一次求值共享的缓存与执行计数。

    缓存以字段名为键；成功和失败结果都缓存，因此同一个中间值被多个字段
    引用时只会真正求值一次。
    """

    __slots__ = ("expressions", "cache", "counts", "resolving")

    def __init__(self, expressions: Mapping[str, Expression]) -> None:
        self.expressions = expressions
        self.cache: dict[str, Evaluation] = {}
        self.counts: dict[str, int] = {}
        self.resolving: list[str] = []

    def root(self, name: str) -> Evaluation:
        """以 ``name`` 自身为错误位置的根求值；结果写入缓存。"""

        cached = self.cache.get(name)
        if cached is not None:
            return cached
        if name in self.resolving:
            start = self.resolving.index(name)
            chain = tuple(self.resolving[start:]) + (name,)
            return Evaluation(
                error=EvalError(
                    ErrorCode.CYCLE,
                    ErrorLocation(name, ()),
                    "循环引用：" + " -> ".join(chain),
                    frozenset(chain),
                )
            )
        self.resolving.append(name)
        self.counts[name] = self.counts.get(name, 0) + 1
        try:
            result = self.expressions[name].evaluate(_EvalContext(self, name), ())
        finally:
            self.resolving.pop()
        self.cache[name] = result
        return result


class _EvalContext:
    """单个顶层字段的求值上下文（共享缓存由 :class:`_Session` 持有）。"""

    __slots__ = ("_session", "field")

    def __init__(self, session: _Session, field: str) -> None:
        self._session = session
        self.field = field

    def evaluate_named(self, name: str, path: tuple[str, ...]) -> Evaluation:
        if name not in self._session.expressions:
            return Evaluation(
                error=EvalError(
                    ErrorCode.UNKNOWN_REFERENCE,
                    ErrorLocation(self.field, path),
                    f"未定义的源字段 {name!r}",
                )
            )
        root = self._session.root(name)
        if root.ok:
            assert root.error is None
            return Evaluation(value=root.value, dependencies=root.dependencies | {name})
        assert root.error is not None
        # 根错误的位置以 name 为字段、路径相对 name 的表达式；重挂到当前外层字段。
        return Evaluation(error=root.error.rebased(self.field, path).with_sources({name}))


def evaluate_fields(
    expressions: Mapping[str, Expression],
    names: Iterable[str] | None = None,
) -> tuple[dict[str, Evaluation], dict[str, int]]:
    """在一次共享会话中求值多个字段。

    返回 ``(结果, 执行计数)``。``执行计数`` 记录每个源表达式真正执行的次数，
    可用于确认共享中间值只求值一次。
    """

    session = _Session(expressions)
    order = tuple(expressions) if names is None else tuple(names)
    results: dict[str, Evaluation] = {}
    for name in order:
        root = session.root(name)
        if root.ok:
            results[name] = root
        else:
            assert root.error is not None
            results[name] = Evaluation(error=root.error.with_sources({name}))
    return results, dict(session.counts)


def evaluate_field(expressions: Mapping[str, Expression], name: str) -> Evaluation:
    """求值单个字段（独立会话，不与其他字段共享缓存）。"""

    return evaluate_fields(expressions, (name,))[0][name]


# 便于声明配置的小写构造函数 ------------------------------------------------


def const(value: Any) -> Const:
    return Const(value)


def ref(name: str) -> Ref:
    return Ref(name)


def concat(*parts: Expression) -> Concat:
    return Concat(*parts)


def select(condition: Expression, if_true: Expression, if_false: Expression) -> Select:
    return Select(condition, if_true, if_false)


__all__ = [
    "Concat",
    "Const",
    "Evaluation",
    "Expression",
    "Ref",
    "Select",
    "concat",
    "const",
    "evaluate_field",
    "evaluate_fields",
    "ref",
    "select",
]
