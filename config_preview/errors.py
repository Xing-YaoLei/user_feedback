"""错误与求值位置。

配置表达式没有源码行号，因此错误位置用“字段名 + 表达式路径”表示，
例如 ``banner.concat[1].ref(missing)``。

路径只包含结构信息（操作序号、条件分支、被引用字段名），不会包含源字段的
值。``EvalError.involved_sources`` 记录错误链经过的源；只要其中有一个查看者
无权了解，预览就不会披露错误本身（否则利用“某个分支报错”就能推断受限条件的
取值）。
"""

from __future__ import annotations

from dataclasses import dataclass
from enum import Enum
from typing import Iterable


class ErrorCode(str, Enum):
    UNKNOWN_REFERENCE = "unknown_reference"
    CYCLE = "cycle"
    TYPE_ERROR = "type_error"
    NON_BOOLEAN_CONDITION = "non_boolean_condition"


@dataclass(frozen=True, slots=True)
class ErrorLocation:
    """一个错误在配置中的位置。

    ``field`` 是最外层预览字段；``path`` 是从该字段表达式内到出错节点的
    路径片段，例如 ``("concat[1]", "ref(missing)")``。
    """

    field: str
    path: tuple[str, ...] = ()

    def render(self) -> str:
        return self.field + "".join(f".{step}" for step in self.path)

    def to_dict(self) -> dict[str, object]:
        return {
            "field": self.field,
            "path": list(self.path),
            "location": self.render(),
        }


class EvalError(Exception):
    """求值错误。

    ``involved_sources`` 是错误链中经过的命名源（可能包括无权查看的源）；
    预览层据此决定能否向查看者披露错误。
    """

    __slots__ = ("code", "location", "message", "involved_sources")

    def __init__(
        self,
        code: ErrorCode,
        location: ErrorLocation,
        message: str,
        involved_sources: Iterable[str] = frozenset(),
    ) -> None:
        if not isinstance(code, ErrorCode):
            try:
                code = ErrorCode(code)
            except ValueError:
                raise ValueError(f"未知错误码 {code!r}") from None
        self.code = code
        self.location = location
        self.message = message
        self.involved_sources = frozenset(involved_sources)
        super().__init__(f"{self.code.value}: {message} at {location.render()}")

    def with_sources(self, names: Iterable[str]) -> "EvalError":
        """返回一个额外记录 ``names`` 的错误副本。"""

        return EvalError(
            self.code,
            self.location,
            self.message,
            self.involved_sources | frozenset(names),
        )

    def rebased(self, field: str, prefix: tuple[str, ...]) -> "EvalError":
        """把相对路径的错误挂到另一个外层字段下。"""

        return EvalError(
            self.code,
            ErrorLocation(field, prefix + self.location.path),
            self.message,
            self.involved_sources,
        )

    def to_dict(self) -> dict[str, object]:
        return {
            "code": self.code.value,
            **self.location.to_dict(),
            "message": self.message,
        }


class ConfigValidationError(ValueError):
    """配置结构本身不合法。"""
