"""Declarative cross-field constraints for configuration rehearsal.

Constraints are immutable expression objects.  They can be combined with
``all_of`` / ``any_of`` / ``negate`` / ``implies`` and can be built from a
JSON-friendly spec with :func:`from_spec` (and :func:`from_specs`).

A field is always referenced by name (a plain ``str``) on the left-hand side of
an atomic constraint.  On the right-hand side a plain value is a literal, while
``field("other")`` (a :class:`FieldRef`) refers to another field of the
configuration.
"""

from __future__ import annotations

import operator
from dataclasses import dataclass
from typing import Any, Iterable, Mapping, Sequence, Union

__all__ = [
    "ConfigError",
    "Constraint",
    "FieldRef",
    "field",
    "eq",
    "neq",
    "lt",
    "le",
    "gt",
    "ge",
    "all_of",
    "any_of",
    "negate",
    "implies",
    "same_value",
    "check",
    "from_spec",
    "from_specs",
]


class ConfigError(ValueError):
    """Raised when the rehearsal input itself is malformed."""


class FieldRef:
    """A reference to another configuration field (right-hand side only)."""

    __slots__ = ("name",)

    def __init__(self, name: str) -> None:
        if not isinstance(name, str) or not name:
            raise ConfigError("a field reference needs a non-empty string name")
        self.name = name

    def __repr__(self) -> str:  # pragma: no cover - cosmetic
        return f"field({self.name!r})"

    def __eq__(self, other: object) -> bool:
        return isinstance(other, FieldRef) and other.name == self.name

    def __hash__(self) -> int:
        return hash((FieldRef, self.name))


def field(name: str) -> FieldRef:
    """Refer to another field, e.g. ``neq("a", field("b"))``."""

    return FieldRef(name)


def same_value(left: Any, right: Any) -> bool:
    """Equality used for configuration values.

    ``bool`` is kept distinct from ``int`` so ``False`` does not silently equal
    ``0`` (Python's built-in ``==`` would otherwise conflate them).
    """

    if isinstance(left, bool) or isinstance(right, bool):
        return isinstance(left, bool) and isinstance(right, bool) and left == right
    return left == right


def _format_operand(operand: Any) -> str:
    if isinstance(operand, FieldRef):
        return operand.name
    return repr(operand)


def _read(state: Mapping[str, Any], operand: Any) -> Any:
    if isinstance(operand, FieldRef):
        return state[operand.name]
    return operand


def _as_constraint(term: Any) -> "Constraint":
    if not isinstance(term, Constraint):
        raise ConfigError(
            f"expected a Constraint, got {type(term).__name__}: {term!r}"
        )
    return term


class Constraint:
    """Base class for constraint expressions."""

    def holds(self, state: Mapping[str, Any]) -> bool:
        raise NotImplementedError

    def describe(self) -> str:
        raise NotImplementedError

    def referenced_fields(self) -> frozenset[str]:
        return frozenset()

    def __repr__(self) -> str:  # pragma: no cover - cosmetic
        return f"<constraint {self.describe()}>"


@dataclass(frozen=True)
class Equals(Constraint):
    left: str
    right: Any

    def __post_init__(self) -> None:
        _validate_left(self.left)

    def holds(self, state: Mapping[str, Any]) -> bool:
        return same_value(state[self.left], _read(state, self.right))

    def describe(self) -> str:
        return f"{self.left} == {_format_operand(self.right)}"

    def referenced_fields(self) -> frozenset[str]:
        names = {self.left}
        if isinstance(self.right, FieldRef):
            names.add(self.right.name)
        return frozenset(names)


@dataclass(frozen=True)
class NotEquals(Constraint):
    left: str
    right: Any

    def __post_init__(self) -> None:
        _validate_left(self.left)

    def holds(self, state: Mapping[str, Any]) -> bool:
        return not same_value(state[self.left], _read(state, self.right))

    def describe(self) -> str:
        return f"{self.left} != {_format_operand(self.right)}"

    def referenced_fields(self) -> frozenset[str]:
        names = {self.left}
        if isinstance(self.right, FieldRef):
            names.add(self.right.name)
        return frozenset(names)


_COMPARISONS = {
    "lt": (operator.lt, "<"),
    "le": (operator.le, "<="),
    "gt": (operator.gt, ">"),
    "ge": (operator.ge, ">="),
}


@dataclass(frozen=True)
class Compare(Constraint):
    left: str
    op: str
    right: Any

    def __post_init__(self) -> None:
        _validate_left(self.left)
        if self.op not in _COMPARISONS:
            raise ConfigError(
                f"unknown comparison operator {self.op!r}; "
                f"expected one of {sorted(_COMPARISONS)}"
            )

    def holds(self, state: Mapping[str, Any]) -> bool:
        func = _COMPARISONS[self.op][0]
        try:
            return bool(func(state[self.left], _read(state, self.right)))
        except TypeError as exc:
            raise ConfigError(
                f"constraint {self.describe()!r} cannot be evaluated on "
                f"values {state[self.left]!r} and {_read(state, self.right)!r}: {exc}"
            ) from exc

    def describe(self) -> str:
        return f"{self.left} {_COMPARISONS[self.op][1]} {_format_operand(self.right)}"

    def referenced_fields(self) -> frozenset[str]:
        names = {self.left}
        if isinstance(self.right, FieldRef):
            names.add(self.right.name)
        return frozenset(names)


@dataclass(frozen=True)
class All(Constraint):
    terms: tuple[Constraint, ...]

    def __post_init__(self) -> None:
        object.__setattr__(self, "terms", tuple(_as_constraint(t) for t in self.terms))

    def holds(self, state: Mapping[str, Any]) -> bool:
        return all(term.holds(state) for term in self.terms)

    def describe(self) -> str:
        return "all(" + ", ".join(term.describe() for term in self.terms) + ")"

    def referenced_fields(self) -> frozenset[str]:
        return frozenset().union(*(term.referenced_fields() for term in self.terms))


@dataclass(frozen=True)
class AnyOf(Constraint):
    terms: tuple[Constraint, ...]

    def __post_init__(self) -> None:
        object.__setattr__(self, "terms", tuple(_as_constraint(t) for t in self.terms))

    def holds(self, state: Mapping[str, Any]) -> bool:
        return any(term.holds(state) for term in self.terms)

    def describe(self) -> str:
        return "any(" + ", ".join(term.describe() for term in self.terms) + ")"

    def referenced_fields(self) -> frozenset[str]:
        return frozenset().union(*(term.referenced_fields() for term in self.terms))


@dataclass(frozen=True)
class Negation(Constraint):
    term: Constraint

    def __post_init__(self) -> None:
        object.__setattr__(self, "term", _as_constraint(self.term))

    def holds(self, state: Mapping[str, Any]) -> bool:
        return not self.term.holds(state)

    def describe(self) -> str:
        return f"not({self.term.describe()})"

    def referenced_fields(self) -> frozenset[str]:
        return self.term.referenced_fields()


@dataclass(frozen=True)
class Implies(Constraint):
    condition: Constraint
    consequence: Constraint

    def __post_init__(self) -> None:
        object.__setattr__(self, "condition", _as_constraint(self.condition))
        object.__setattr__(self, "consequence", _as_constraint(self.consequence))

    def holds(self, state: Mapping[str, Any]) -> bool:
        return (not self.condition.holds(state)) or self.consequence.holds(state)

    def describe(self) -> str:
        return (
            f"if {self.condition.describe()} then {self.consequence.describe()}"
        )

    def referenced_fields(self) -> frozenset[str]:
        return self.condition.referenced_fields() | self.consequence.referenced_fields()


def _validate_left(left: Any) -> None:
    if not isinstance(left, str) or not left:
        raise ConfigError(
            f"the left-hand side of a constraint must be a field name, got {left!r}"
        )


def _left_name(left: Union[str, FieldRef]) -> str:
    if isinstance(left, FieldRef):
        return left.name
    _validate_left(left)
    return left


def eq(left: Union[str, FieldRef], right: Any) -> Equals:
    """``left == right`` where ``right`` is a literal or ``field("name")``."""

    return Equals(_left_name(left), right)


def neq(left: Union[str, FieldRef], right: Any) -> NotEquals:
    """``left != right``; use ``neq("a", field("b"))`` for distinctness."""

    return NotEquals(_left_name(left), right)


def lt(left: Union[str, FieldRef], right: Any) -> Compare:
    return Compare(_left_name(left), "lt", right)


def le(left: Union[str, FieldRef], right: Any) -> Compare:
    return Compare(_left_name(left), "le", right)


def gt(left: Union[str, FieldRef], right: Any) -> Compare:
    return Compare(_left_name(left), "gt", right)


def ge(left: Union[str, FieldRef], right: Any) -> Compare:
    return Compare(_left_name(left), "ge", right)


def all_of(*terms: Constraint) -> All:
    return All(tuple(terms))


def any_of(*terms: Constraint) -> AnyOf:
    return AnyOf(tuple(terms))


def negate(term: Constraint) -> Negation:
    return Negation(term)


def implies(condition: Constraint, consequence: Constraint) -> Implies:
    return Implies(condition, consequence)


def check(
    config: Mapping[str, Any], constraints: Iterable[Constraint]
) -> tuple[str, ...]:
    """Return the descriptions of constraints violated by ``config``.

    An empty tuple means the configuration is legal.
    """

    violations: list[str] = []
    for expr in constraints:
        expr = _as_constraint(expr)
        try:
            ok = expr.holds(config)
        except KeyError as exc:
            raise ConfigError(
                f"constraint {expr.describe()!r} references field {exc.args[0]!r} "
                "which is not present in the configuration"
            ) from exc
        if not ok:
            violations.append(expr.describe())
    return tuple(violations)


# ---------------------------------------------------------------------------
# JSON-friendly specs
# ---------------------------------------------------------------------------

_ATOMIC_KINDS = {"eq", "neq", "lt", "le", "gt", "ge"}
_MISSING = object()


def _spec_operand(value: Any) -> Any:
    if isinstance(value, Mapping):
        if set(value) != {"field"} or not isinstance(value["field"], str):
            raise ConfigError(
                "a field operand must look like {\"field\": \"name\"}, "
                f"got {value!r}"
            )
        return field(value["field"])
    return value


def _spec_left(spec: Mapping[str, Any]) -> str:
    if "left" not in spec:
        raise ConfigError(f"constraint spec is missing 'left': {spec!r}")
    left = spec["left"]
    if isinstance(left, Mapping):
        left = _spec_operand(left)
    if isinstance(left, FieldRef):
        return left.name
    return _left_name(left)


def _spec_right(spec: Mapping[str, Any]) -> Any:
    if "right" not in spec:
        raise ConfigError(f"constraint spec is missing 'right': {spec!r}")
    return _spec_operand(spec["right"])


def from_spec(spec: Any) -> Constraint:
    """Build a constraint from a JSON-friendly mapping.

    Supported ``type`` values: ``eq``, ``neq``, ``lt``, ``le``, ``gt``, ``ge``,
    ``all``, ``any``, ``not``, ``implies``.  ``all``/``any`` take ``items``,
    ``not`` takes ``item``, ``implies`` takes ``if`` and ``then``.
    """

    if isinstance(spec, Constraint):
        return spec
    if not isinstance(spec, Mapping):
        raise ConfigError(f"constraint spec must be a mapping, got {spec!r}")

    kind = spec.get("type")
    if kind in _ATOMIC_KINDS:
        left = _spec_left(spec)
        right = _spec_right(spec)
        return {"eq": eq, "neq": neq, "lt": lt, "le": le, "gt": gt, "ge": ge}[
            kind
        ](left, right)

    if kind in ("all", "any"):
        items = spec.get("items", _MISSING)
        if items is _MISSING:
            raise ConfigError(f"{kind!r} constraint is missing 'items': {spec!r}")
        if not isinstance(items, Sequence) or isinstance(items, (str, bytes)):
            raise ConfigError(f"'items' must be a list of constraint specs: {spec!r}")
        terms = tuple(from_spec(item) for item in items)
        return all_of(*terms) if kind == "all" else any_of(*terms)

    if kind == "not":
        if "item" not in spec:
            raise ConfigError(f"'not' constraint is missing 'item': {spec!r}")
        return negate(from_spec(spec["item"]))

    if kind == "implies":
        if "if" not in spec or "then" not in spec:
            raise ConfigError(
                f"'implies' constraint needs 'if' and 'then': {spec!r}"
            )
        return implies(from_spec(spec["if"]), from_spec(spec["then"]))

    raise ConfigError(
        f"unknown constraint type {kind!r}; expected one of "
        f"{sorted(_ATOMIC_KINDS | {'all', 'any', 'not', 'implies'})}"
    )


def from_specs(specs: Iterable[Any]) -> tuple[Constraint, ...]:
    """Build a tuple of constraints from a list of specs."""

    if isinstance(specs, (str, bytes, Mapping)):
        raise ConfigError("'constraints' must be a list of constraint specs")
    return tuple(from_spec(spec) for spec in specs)
