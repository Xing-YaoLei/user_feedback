"""配置、源字段与面向查看者的预览结果。

一个 :class:`Config` 由若干命名源字段组成。每个源字段有一段表达式，并用
``visible_to`` 声明哪些用户组有权了解它。表达式可以引用其他源字段，因此
一个字段的“实际依赖”是求值过程中真正参与的那些源字段（传递闭包），包括
决定 ``select`` 分支的条件、不含未选中的分支。

:meth:`Config.preview` 针对一个查看者求值并生成 :class:`Preview`：

* 字段名始终可见；
* 只有查看者有权了解该字段本身、且有权了解它**全部**实际依赖时，值才显示；
* 否则值是固定的隐藏状态 :data:`HIDDEN`。无论是“依赖受限”“字段本身受限”
  还是“求值出错且错误链碰到受限源”，对外都是同一种隐藏形态，避免通过差异
  推断受限内容；
* 隐藏字段的依赖列表只列与分支无关的保证依赖（见
  :mod:`config_preview.analysis`），并且只列查看者有权了解的源；
* 可见字段的依赖列表是查看者有权了解的那部分实际依赖；
* 求值出错且全部涉及源对查看者可见时，给出错误码、消息和错误位置。

:meth:`Config.evaluate` 与 :meth:`Config.actual_dependencies` 是服务端入口，
记录每个字段实际依赖的完整集合，返回值不按查看者过滤，不应直接发给查看者。
"""

from __future__ import annotations

from dataclasses import dataclass
from enum import Enum
from types import MappingProxyType
from typing import Any, Iterable, Mapping, Sequence

from .analysis import guaranteed_dependencies
from .errors import ConfigValidationError, EvalError, ErrorLocation
from .expressions import Evaluation, Expression, evaluate_fields
from .permissions import PUBLIC_GROUPS, Viewer, normalize_groups


HIDDEN_TEXT = "<hidden>"


class _Hidden(str):
    """隐藏状态：即是字符串 ``"<hidden>"``，又是唯一哨兵。

    这样 ``field.value == "<hidden>"`` 这类直观比较成立，同时可以用
    ``field.value is HIDDEN`` 精确判断；序列化后同样得到 ``"<hidden>"``。
    """

    __slots__ = ()
    _instance: "_Hidden | None" = None

    def __new__(cls) -> "_Hidden":
        if cls._instance is None:
            cls._instance = super().__new__(cls, HIDDEN_TEXT)
        return cls._instance

    def __repr__(self) -> str:
        return f"HIDDEN({HIDDEN_TEXT})"

    def __reduce__(self) -> str:
        return "HIDDEN"


HIDDEN = _Hidden()


class FieldStatus(str, Enum):
    VISIBLE = "visible"
    HIDDEN = "hidden"
    ERROR = "error"


@dataclass(frozen=True, slots=True, init=False)
class SourceField:
    """一个命名源字段及其可见范围。"""

    name: str
    expression: Expression
    visible_to: frozenset[str]

    def __init__(
        self,
        name: str,
        expression: Expression,
        visible_to: Iterable[str] | str = PUBLIC_GROUPS,
    ) -> None:
        if not isinstance(name, str) or not name.strip():
            raise ConfigValidationError("源字段名必须是非空字符串")
        if not isinstance(expression, Expression):
            raise ConfigValidationError(
                f"源字段 {name!r} 的表达式必须是 Expression，实际是 "
                f"{type(expression).__name__}"
            )
        object.__setattr__(self, "name", name)
        object.__setattr__(self, "expression", expression)
        object.__setattr__(self, "visible_to", normalize_groups(visible_to))

    def to_dict(self) -> dict[str, object]:
        return {
            "name": self.name,
            "expression": self.expression.to_dict(),
            "visible_to": sorted(self.visible_to),
        }


@dataclass(frozen=True, slots=True, init=False)
class Config:
    """一组源字段。字段名即表达式内部可见的引用名。"""

    fields: Mapping[str, SourceField]

    def __init__(
        self, fields: Iterable[SourceField] | Mapping[str, SourceField]
    ) -> None:
        if isinstance(fields, Mapping):
            items = list(fields.items())
        else:
            items = [(field.name, field) for field in fields]
        if not items:
            raise ConfigValidationError("配置至少需要一个源字段")
        collected: dict[str, SourceField] = {}
        for key, field in items:
            if not isinstance(field, SourceField):
                raise ConfigValidationError("配置项必须是 SourceField")
            if key != field.name:
                raise ConfigValidationError(
                    f"配置键 {key!r} 与源字段名 {field.name!r} 不一致"
                )
            if field.name in collected:
                raise ConfigValidationError(f"重复的源字段名 {field.name!r}")
            collected[field.name] = field
        object.__setattr__(self, "fields", MappingProxyType(collected))

    def __getitem__(self, name: str) -> SourceField:
        return self.fields[name]

    def __len__(self) -> int:
        return len(self.fields)

    # ------------------------------------------------------------------
    # 服务端求值
    # ------------------------------------------------------------------

    def evaluate(
        self,
        names: Sequence[str] | None = None,
    ) -> tuple[dict[str, Evaluation], dict[str, int]]:
        """在一次共享会话中求值，返回各字段结果与源表达式执行次数。

        执行次数可用于确认被多个字段引用的中间值只真正求值一次。
        """

        selected = self._resolve_names(names)
        expressions = {
            name: field.expression for name, field in self.fields.items()
        }
        return evaluate_fields(expressions, selected)

    def actual_dependencies(
        self,
        names: Sequence[str] | None = None,
    ) -> dict[str, frozenset[str]]:
        """每个字段实际依赖的源字段集合（服务端视角，不含字段自身）。

        依赖包含决定 ``select`` 分支的条件，但不包含未选中的分支。
        """

        selected = self._resolve_names(names)
        evaluations, _counts = self.evaluate(selected)
        result: dict[str, frozenset[str]] = {}
        for name in selected:
            present = _involved_sources(evaluations[name], self.fields) - {name}
            result[name] = present
        return result

    # ------------------------------------------------------------------
    # 面向查看者的预览
    # ------------------------------------------------------------------

    def preview(
        self,
        viewer: Viewer,
        fields: Sequence[str] | None = None,
    ) -> "Preview":
        """为 ``viewer`` 预览 ``fields``（默认预览全部源字段）。"""

        if not isinstance(viewer, Viewer):
            raise TypeError(f"viewer 必须是 Viewer，实际是 {type(viewer).__name__}")
        selected = self._resolve_names(fields)
        evaluations, _counts = self.evaluate(selected)

        previewed: list[FieldPreview] = []
        for name in selected:
            evaluation = evaluations[name]
            source = self.fields[name]
            involved = _involved_sources(evaluation, self.fields) - {name}
            # 字段自身的受理范围单独检查：字段本身受限时，即便不依赖别人也不显示。
            hidden_names = frozenset(
                dep
                for dep in involved
                if not viewer.can_see(self.fields[dep].visible_to)
            )
            accessible = accessible_dependencies(involved, self.fields, viewer)
            own_visible = viewer.can_see(source.visible_to)

            if not own_visible or hidden_names:
                # 固定的隐藏形态：值恒为 HIDDEN，不携带错误，不区分隐藏原因；
                # 依赖只列出与分支无关的“保证依赖”，否则依赖列表会泄露受限条件
                # 选中的是哪一支。
                guaranteed = guaranteed_dependencies(self.fields, name)
                previewed.append(
                    FieldPreview(
                        name=name,
                        status=FieldStatus.HIDDEN,
                        value=HIDDEN,
                        visible_to=source.visible_to,
                        dependencies=accessible_dependencies(
                            guaranteed, self.fields, viewer
                        ),
                    )
                )
            elif evaluation.ok:
                previewed.append(
                    FieldPreview(
                        name=name,
                        status=FieldStatus.VISIBLE,
                        value=evaluation.value,
                        visible_to=source.visible_to,
                        dependencies=accessible,
                    )
                )
            else:
                assert evaluation.error is not None
                previewed.append(
                    FieldPreview(
                        name=name,
                        status=FieldStatus.ERROR,
                        value=None,
                        visible_to=source.visible_to,
                        dependencies=accessible,
                        error=evaluation.error,
                    )
                )

        return Preview(viewer=viewer, fields=tuple(previewed))

    # ------------------------------------------------------------------

    def _resolve_names(self, names: Sequence[str] | None) -> tuple[str, ...]:
        if names is None:
            return tuple(self.fields)
        selected = tuple(names)
        if not selected:
            raise ConfigValidationError("至少需要一个字段")
        unknown = [name for name in selected if name not in self.fields]
        if unknown:
            raise ConfigValidationError(f"未知的字段：{', '.join(unknown)}")
        if len(set(selected)) != len(selected):
            raise ConfigValidationError("字段不能重复")
        return selected


def _involved_sources(
    evaluation: Evaluation, fields: Mapping[str, SourceField]
) -> frozenset[str]:
    """一次求值涉及的所有源字段名（成功取依赖，失败取错误链）。"""

    names = (
        evaluation.dependencies
        if evaluation.ok
        else evaluation.error.involved_sources
    )
    return frozenset(name for name in names if name in fields)


def accessible_dependencies(
    names: Iterable[str],
    fields: Mapping[str, SourceField],
    viewer: Viewer,
) -> tuple["Dependency", ...]:
    """把依赖集合过滤成查看者有权了解的部分（只含名字与可见组）。"""

    return tuple(
        Dependency(name=name, visible_to=fields[name].visible_to)
        for name in sorted(set(names))
        if name in fields and viewer.can_see(fields[name].visible_to)
    )


@dataclass(frozen=True, slots=True)
class Dependency:
    """查看者有权了解的一个实际依赖源。

    不携带源的值：源本身可能依赖受限内容，透出它的值会绕过“全部依赖可见
    才显示”的规则。
    """

    name: str
    visible_to: frozenset[str]

    def to_dict(self) -> dict[str, object]:
        return {"name": self.name, "visible_to": sorted(self.visible_to)}


@dataclass(frozen=True, slots=True)
class FieldPreview:
    """一个字段面向某个查看者的预览结果。"""

    name: str
    status: FieldStatus
    value: Any
    visible_to: frozenset[str]
    dependencies: tuple[Dependency, ...] = ()
    error: EvalError | None = None

    @property
    def hidden(self) -> bool:
        return self.status is FieldStatus.HIDDEN

    @property
    def location(self) -> ErrorLocation | None:
        """错误位置；隐藏状态不携带任何错误信息。"""

        return None if self.error is None else self.error.location

    @property
    def error_message(self) -> str | None:
        return None if self.error is None else self.error.message

    def to_dict(self) -> dict[str, object]:
        if self.status is FieldStatus.VISIBLE:
            value: object = self.value
        elif self.status is FieldStatus.HIDDEN:
            value = HIDDEN_TEXT
        else:
            value = None
        return {
            "name": self.name,
            "status": self.status.value,
            "value": value,
            "visible_to": sorted(self.visible_to),
            "dependencies": [dep.to_dict() for dep in self.dependencies],
            "error": None if self.error is None else self.error.to_dict(),
        }


@dataclass(frozen=True, slots=True)
class Preview:
    """一次配置预览的完整结果。"""

    viewer: Viewer
    fields: tuple[FieldPreview, ...]

    def __getitem__(self, name: str) -> FieldPreview:
        for field in self.fields:
            if field.name == name:
                return field
        raise KeyError(name)

    def get(self, name: str, default: Any = None) -> FieldPreview | Any:
        try:
            return self[name]
        except KeyError:
            return default

    def values(self) -> dict[str, Any]:
        """字段名到对外值的映射（隐藏字段为 :data:`HIDDEN_TEXT`）。"""

        return {
            field.name: (
                field.value
                if field.status is FieldStatus.VISIBLE
                else HIDDEN_TEXT
                if field.status is FieldStatus.HIDDEN
                else None
            )
            for field in self.fields
        }

    def to_dict(self) -> dict[str, object]:
        return {
            "viewer": {
                "name": self.viewer.name,
                "groups": sorted(self.viewer.groups),
            },
            "fields": [field.to_dict() for field in self.fields],
        }


__all__ = [
    "Config",
    "Dependency",
    "FieldPreview",
    "FieldStatus",
    "HIDDEN",
    "HIDDEN_TEXT",
    "Preview",
    "SourceField",
    "accessible_dependencies",
]
