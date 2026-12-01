"""Plan a legal, step-minimal sequence of single-field configuration changes."""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field as dc_field
from typing import Any, Iterable, Mapping, Sequence

from .constraints import (
    ConfigError,
    Constraint,
    check,
    from_specs,
    same_value,
)

__all__ = [
    "Step",
    "RehearsalPlan",
    "SearchLimitExceeded",
    "rehearse",
    "verify_steps",
    "DEFAULT_STATE_LIMIT",
]

DEFAULT_STATE_LIMIT = 200_000


# ---------------------------------------------------------------------------
# Result types
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Step:
    """One atomic configuration change: ``field`` goes from ``previous`` to ``value``."""

    field: str
    value: Any
    previous: Any

    def describe(self) -> str:
        return f"{self.field}: {self.previous!r} -> {self.value!r}"

    def to_dict(self, index: int | None = None) -> dict[str, Any]:
        data: dict[str, Any] = {
            "field": self.field,
            "from": self.previous,
            "to": self.value,
        }
        if index is not None:
            data = {"step": index, **data}
        return data


@dataclass(frozen=True)
class RehearsalPlan:
    """Outcome of :func:`rehearse`.

    ``feasible`` plans carry ``steps`` and the ``states`` they pass through
    (initial state first, target state last).  Infeasible plans explain why:
    which fields can never settle at their target value (``blocked_fields``,
    with the constraints involved in ``blocking_constraints``), which legal
    states are reachable places to pause (``settled_states``), and which
    constraints the target or the current state violates (``target_violations``
    and ``initial_violations``).
    """

    feasible: bool
    steps: tuple[Step, ...] = ()
    states: tuple[dict[str, Any], ...] = ()
    required_changes: tuple[str, ...] = ()
    blocked_fields: tuple[str, ...] = ()
    blocking_constraints: Mapping[str, tuple[str, ...]] = dc_field(
        default_factory=dict
    )
    settled_states: tuple[dict[str, Any], ...] = ()
    target_violations: tuple[str, ...] = ()
    initial_violations: tuple[str, ...] = ()
    message: str = ""

    def explain(self) -> str:
        """Human-readable summary of the plan or the diagnosis."""

        return self.message

    def to_dict(self) -> dict[str, Any]:
        return {
            "feasible": self.feasible,
            "steps": [
                step.to_dict(index)
                for index, step in enumerate(self.steps, start=1)
            ],
            "states": [dict(state) for state in self.states],
            "required_changes": list(self.required_changes),
            "blocked_fields": list(self.blocked_fields),
            "blocking_constraints": {
                name: list(descriptions)
                for name, descriptions in self.blocking_constraints.items()
            },
            "settled_states": [dict(state) for state in self.settled_states],
            "target_violations": list(self.target_violations),
            "initial_violations": list(self.initial_violations),
            "message": self.message,
        }


class SearchLimitExceeded(ConfigError):
    """Raised when the reachable state space exceeds ``state_limit``."""


# ---------------------------------------------------------------------------
# Input normalisation
# ---------------------------------------------------------------------------


def _token(value: Any, *, where: str) -> tuple[Any, ...]:
    """Hashable identity of a configuration value.

    ``bool`` is kept separate from ``int`` (so ``True`` is not ``1``), matching
    :func:`config_rehearsal.constraints.same_value`.  Other equal values keep
    Python equality, so ``1`` and ``1.0`` share a token.
    """

    if isinstance(value, bool):
        return ("bool", value)
    try:
        hash(value)
    except TypeError as exc:
        raise ConfigError(
            f"configuration values must be hashable; {where} contains {value!r}"
        ) from exc
    return ("value", value)


def _dedupe(values: Sequence[Any], *, where: str) -> list[Any]:
    seen: dict[tuple[Any, ...], Any] = {}
    for value in values:
        seen.setdefault(_token(value, where=where), value)
    return list(seen.values())


def _normalise_constraints(constraints: Iterable[Any]) -> tuple[Constraint, ...]:
    if isinstance(constraints, (str, bytes, Mapping, Constraint)):
        raise ConfigError("'constraints' must be an iterable of constraints")
    return from_specs(tuple(constraints))


def _normalise_mapping(
    value: Any, *, name: str, fields: Sequence[str]
) -> dict[str, Any]:
    if not isinstance(value, Mapping):
        raise ConfigError(f"{name!r} must be a mapping of field name to value")
    missing = [field for field in fields if field not in value]
    unknown = [key for key in value if key not in fields]
    if missing:
        raise ConfigError(f"{name!r} is missing field(s): {', '.join(missing)}")
    if unknown:
        raise ConfigError(f"{name!r} mentions unknown field(s): {', '.join(map(str, unknown))}")
    return {field: value[field] for field in fields}


def _candidate_values(
    allowed_values: Mapping[str, Sequence[Any]],
    transition_values: Mapping[str, Sequence[Any]] | None,
    allow_transition_values: bool,
) -> dict[str, list[Any]]:
    names = list(allowed_values)
    transitions: Mapping[str, Sequence[Any]] = transition_values or {}

    for name, values in allowed_values.items():
        if isinstance(values, (str, bytes)) or not isinstance(values, Sequence):
            raise ConfigError(
                f"allowed values for {name!r} must be a sequence, got {values!r}"
            )
        if not values:
            raise ConfigError(f"field {name!r} has no allowed values")

    if not isinstance(transitions, Mapping):
        raise ConfigError("'transition_values' must be a mapping")
    unknown = [name for name in transitions if name not in names]
    if unknown:
        raise ConfigError(
            "transition values mention unknown field(s): " + ", ".join(map(str, unknown))
        )

    candidates: dict[str, list[Any]] = {}
    for name in names:
        declared = _dedupe(allowed_values[name], where=f"allowed values for {name!r}")
        values = list(declared)
        if allow_transition_values and name in transitions:
            extra = transitions[name]
            if isinstance(extra, (str, bytes)) or not isinstance(extra, Sequence):
                raise ConfigError(
                    f"transition values for {name!r} must be a sequence, got {extra!r}"
                )
            existing = {_token(v, where=name) for v in values}
            for raw in extra:
                token = _token(raw, where=f"transition values for {name!r}")
                if token not in existing:
                    existing.add(token)
                    values.append(raw)
        candidates[name] = values
    return candidates


# ---------------------------------------------------------------------------
# Planning
# ---------------------------------------------------------------------------


def rehearse(
    initial: Mapping[str, Any],
    target: Mapping[str, Any],
    allowed_values: Mapping[str, Sequence[Any]],
    constraints: Iterable[Constraint] = (),
    transition_values: Mapping[str, Sequence[Any]] | None = None,
    *,
    allow_transition_values: bool = True,
    state_limit: int = DEFAULT_STATE_LIMIT,
) -> RehearsalPlan:
    """Find the shortest legal sequence of single-field changes.

    Parameters
    ----------
    initial:
        The current configuration; must name every field exactly once.
        It does not have to satisfy the constraints (a warning is reported),
        because the first move may step out of a drifted state.
    target:
        The desired configuration; must name every field.  Each target value
        must be one of the field's declared ``allowed_values``.
    allowed_values:
        ``{field: [value, ...]}``.  The order of fields and of values is the
        caller's declaration order and is used to break ties between plans of
        equal length.  Values may be of any hashable type.
    constraints:
        Constraint expressions or JSON-friendly specs; every state reached by
        a step is checked against all of them.
    transition_values:
        Optional extra values per field that may be used *as intermediate
        stops* even if the operator would not publish them permanently.  For
        example, a spare "0" that lets two fields swap values while staying
        distinct.  They join the value ordering after the declared values, and
        they are never accepted as the final target value.
    allow_transition_values:
        Set to ``False`` to ignore ``transition_values`` entirely.
    state_limit:
        Safety cap on the number of configurations explored in one
        rehearsal; exceeding it raises :class:`SearchLimitExceeded`.

    Returns
    -------
    RehearsalPlan
        A feasible plan with the minimum number of steps (BFS over the state
        graph), or a diagnosis naming the fields blocked by constraints and
        the legal states in which the operator may pause.

    The first state is the current configuration; constraints are enforced on
    every state produced by a step, including the target.
    """

    if not isinstance(allowed_values, Mapping) or not allowed_values:
        raise ConfigError("'allowed_values' must be a non-empty mapping")
    if not isinstance(initial, Mapping) or not isinstance(target, Mapping):
        raise ConfigError("'initial' and 'target' must be mappings")

    names = list(allowed_values)
    for name in names:
        if not isinstance(name, str) or not name:
            raise ConfigError(f"field names must be non-empty strings, got {name!r}")
    if isinstance(state_limit, bool) or not isinstance(state_limit, int) or state_limit < 1:
        raise ConfigError("'state_limit' must be a positive integer")

    exprs = _normalise_constraints(constraints)
    for expr in exprs:
        unknown = sorted(expr.referenced_fields() - set(names))
        if unknown:
            raise ConfigError(
                f"constraint {expr.describe()!r} references unknown field(s): "
                + ", ".join(unknown)
            )

    initial_state = _normalise_mapping(initial, name="initial", fields=names)
    target_state = _normalise_mapping(target, name="target", fields=names)
    candidates = _candidate_values(
        allowed_values, transition_values, allow_transition_values
    )

    for name in names:
        if not any(
            same_value(target_state[name], value) for value in allowed_values[name]
        ):
            raise ConfigError(
                f"target value {target_state[name]!r} for field {name!r} is not "
                f"one of its allowed values: {list(allowed_values[name])!r}"
            )

    keys = names

    def state_key(state: Mapping[str, Any]) -> tuple[Any, ...]:
        return tuple(_token(state[name], where=name) for name in keys)

    initial_violations = check(initial_state, exprs)
    target_violations = check(target_state, exprs)
    target_legal = not target_violations

    required_changes = tuple(
        name
        for name in names
        if not same_value(initial_state[name], target_state[name])
    )

    start_key = state_key(initial_state)
    target_key = state_key(target_state)

    if start_key == target_key and target_legal:
        message = (
            "Already at the target: no steps are needed"
            + (
                " and the current state satisfies all constraints."
                if not initial_violations
                else "; note that the current state violates: "
                + "; ".join(initial_violations)
            )
        )
        return RehearsalPlan(
            feasible=True,
            steps=(),
            states=(dict(initial_state),),
            required_changes=(),
            initial_violations=initial_violations,
            target_violations=(),
            message=message,
        )

    # ------------------------------------------------------------------
    # Breadth-first search over legal single-field changes.
    # ------------------------------------------------------------------

    legal_cache: dict[tuple[Any, ...], bool] = {}

    def is_legal(key: tuple[Any, ...], state: Mapping[str, Any]) -> bool:
        cached = legal_cache.get(key)
        if cached is None:
            cached = not check(state, exprs)
            legal_cache[key] = cached
        return cached

    states: dict[tuple[Any, ...], dict[str, Any]] = {start_key: initial_state}
    visited: set[tuple[Any, ...]] = {start_key}
    parents: dict[tuple[Any, ...], tuple[Any, ...] | None] = {start_key: None}
    discovered_from: dict[tuple[Any, ...], tuple[str, Any]] = {}

    pending: deque[tuple[Any, ...]] = deque([start_key])
    found: tuple[Any, ...] | None = None

    while pending:
        key = pending.popleft()
        state = states[key]
        for name in names:
            current_token = _token(state[name], where=name)
            for value in candidates[name]:
                token = _token(value, where=f"allowed values for {name!r}")
                if token == current_token:
                    continue
                child_key = state_key({**state, name: value})
                if child_key in visited:
                    continue
                child = {**state, name: value}
                if not is_legal(child_key, child):
                    continue
                if len(visited) >= state_limit:
                    raise SearchLimitExceeded(
                        f"explored {state_limit} states without settling the "
                        "question; raise 'state_limit' or shrink the domains"
                    )
                visited.add(child_key)
                states[child_key] = child
                parents[child_key] = key
                discovered_from[child_key] = (name, state[name])
                if target_legal and child_key == target_key:
                    found = child_key
                    break
                pending.append(child_key)
            if found is not None:
                break

    if found is not None:
        steps_reversed: list[Step] = []
        cursor = found
        while parents[cursor] is not None:
            parent_key = parents[cursor]
            name, previous = discovered_from[cursor]
            steps_reversed.append(
                Step(field=name, value=states[cursor][name], previous=previous)
            )
            cursor = parent_key
        steps = tuple(reversed(steps_reversed))

        path_states = [dict(initial_state)]
        for step in steps:
            current = dict(path_states[-1])
            current[step.field] = step.value
            path_states.append(current)

        message = (
            f"Feasible in {len(steps)} step(s): "
            + "; ".join(step.describe() for step in steps)
            + ". Every intermediate state satisfies all constraints."
        )
        if initial_violations:
            message += (
                " The current state violates: " + "; ".join(initial_violations)
                + "; the first step already leaves it legal."
            )
        return RehearsalPlan(
            feasible=True,
            steps=steps,
            states=tuple(path_states),
            required_changes=required_changes,
            initial_violations=initial_violations,
            message=message,
        )

    # ------------------------------------------------------------------
    # Infeasible: diagnose where the operator is blocked and where to pause.
    # ------------------------------------------------------------------

    individually_blocked: list[str] = []
    blocking: dict[str, tuple[str, ...]] = {}

    for name in required_changes:
        goal_token = _token(target_state[name], where=name)

        # Reachability test: is the field ever seen at its target value in a
        # legal state that the planner can actually get to?
        reached = any(
            _token(state[name], where=name) == goal_token
            for state in states.values()
        )
        if reached:
            continue

        # Explain why: try to park the field at its target from every
        # reachable state; whatever still fails is what blocks it.
        always: set[str] | None = None
        ever: list[str] = []
        for state in states.values():
            if _token(state[name], where=name) == goal_token:
                continue
            child = {**state, name: target_state[name]}
            violations = check(child, exprs)
            if not violations:
                break
            as_set = set(violations)
            always = as_set if always is None else always & as_set
            for description in violations:
                if description not in ever:
                    ever.append(description)
        else:
            individually_blocked.append(name)
            blocking[name] = tuple(
                description
                for description in ever
                if always and description in always
            ) or tuple(ever)

    # Only legal states are useful places to pause.  The start state joins the
    # list only when it already satisfies the constraints; BFS admits nothing
    # else that is illegal.
    settled_states = tuple(
        dict(state)
        for key, state in states.items()
        if key != start_key or not initial_violations
    )

    def _tokens_match(value: Any, goal: Any, name: str) -> bool:
        return _token(value, where=name) == _token(goal, where=name)

    # Joint conflicts: neither field is blocked alone, but their target values
    # cannot coexist in any reachable legal state (e.g. a swap that must keep
    # two fields distinct).
    blocked_pairs: list[tuple[str, str]] = []
    individual = set(individually_blocked)
    for left_index, left in enumerate(required_changes):
        for right in required_changes[left_index + 1 :]:
            if left in individual or right in individual:
                continue
            left_goal = target_state[left]
            right_goal = target_state[right]
            jointly_reachable = any(
                _tokens_match(state[left], left_goal, left)
                and _tokens_match(state[right], right_goal, right)
                for state in states.values()
            )
            if jointly_reachable:
                continue

            blame: list[str] = []
            for mover, other in ((right, left), (left, right)):
                always: set[str] | None = None
                ever: list[str] = []
                for state in states.values():
                    if not _tokens_match(state[other], target_state[other], other):
                        continue
                    if _tokens_match(state[mover], target_state[mover], mover):
                        continue
                    child = {**state, mover: target_state[mover]}
                    violations = check(child, exprs)
                    if not violations:
                        break
                    as_set = set(violations)
                    always = as_set if always is None else always & as_set
                    for description in violations:
                        if description not in ever:
                            ever.append(description)
                else:
                    for description in ever:
                        if (always and description in always) or not always:
                            if description not in blame:
                                blame.append(description)
            blocked_pairs.append((left, right))
            for description in blame:
                for field_name in (left, right):
                    existing = blocking.get(field_name, ())
                    if description not in existing:
                        blocking[field_name] = existing + (description,)

    blocked_fields_ordered = [
        name
        for name in required_changes
        if name in individual or any(name in pair for pair in blocked_pairs)
    ]

    lines = [
        "Infeasible: no sequence of single-field, constraint-preserving "
        "changes reaches the target."
    ]
    if target_violations:
        lines.append(
            "The target itself violates: " + "; ".join(target_violations) + "."
        )
    if blocked_fields_ordered:
        for name in blocked_fields_ordered:
            reasons = blocking.get(name, ())
            status = (
                "it can never settle at"
                if name in individual
                else "it cannot join the others at"
            )
            detail = (
                f" — always blocked by: {'; '.join(reasons)}" if reasons else ""
            )
            lines.append(
                f"Blocked field: {name} — {status} "
                f"{target_state[name]!r} in any legal reachable state{detail}."
            )
    else:
        if not required_changes:
            lines.append(
                "The current state already has the target values, so there is "
                "no field left to change; only the constraints themselves can "
                "be adjusted."
            )
        else:
            lines.append(
                "Every required change is individually reachable, but they "
                "cannot be combined without violating the constraints."
            )
    for left, right in blocked_pairs:
        lines.append(
            f"Jointly blocked: {left} and {right} can never hold "
            f"{target_state[left]!r} and {target_state[right]!r} at the same "
            "time in any legal reachable state."
        )
    lines.append(
        f"You can pause in {len(settled_states)} reachable legal state(s) "
        "(listed in 'settled_states')."
    )
    if blocked_fields_ordered:
        lines.append(
            "Provide spare transition values for the blocked fields or relax "
            "the constraints, then rehearse again."
        )
    if initial_violations:
        lines.append(
            "The current state already violates: "
            + "; ".join(initial_violations)
            + "."
        )

    return RehearsalPlan(
        feasible=False,
        steps=(),
        states=(),
        required_changes=required_changes,
        blocked_fields=tuple(blocked_fields_ordered),
        blocking_constraints=blocking,
        settled_states=settled_states,
        target_violations=target_violations,
        initial_violations=initial_violations,
        message="\n".join(lines),
    )


# ---------------------------------------------------------------------------
# Path verification helper
# ---------------------------------------------------------------------------


def verify_steps(
    initial: Mapping[str, Any],
    steps: Sequence[Step | Mapping[str, Any]],
    constraints: Iterable[Constraint] = (),
    allowed_values: Mapping[str, Sequence[Any]] | None = None,
    transition_values: Mapping[str, Sequence[Any]] | None = None,
    *,
    allow_transition_values: bool = True,
) -> tuple[str, ...]:
    """Check a proposed sequence without planning it.

    Returns a tuple of human-readable problems; an empty tuple means every
    step changes exactly one field, uses a value allowed for that field (when
    ``allowed_values`` is supplied, extended by ``transition_values`` unless
    disabled), and every resulting state satisfies the constraints.  The
    initial state is not required to be legal.
    """

    exprs = _normalise_constraints(constraints)
    state = dict(initial)
    missing = object()

    def describe(index: int, step: Step | Mapping[str, Any]) -> tuple[str, Any, Any]:
        if isinstance(step, Step):
            return step.field, step.value, step.previous
        if isinstance(step, Mapping):
            field = step.get("field")
            if "value" in step:
                value = step["value"]
            elif "to" in step:
                value = step["to"]
            else:
                value = missing
            previous = step.get("previous", step.get("from", missing))
            return field, value, previous
        raise ConfigError(f"step {index} is neither a Step nor a mapping: {step!r}")

    problems: list[str] = []
    transitions: Mapping[str, Sequence[Any]] = (
        transition_values if allow_transition_values and transition_values else {}
    )
    for index, raw_step in enumerate(steps, start=1):
        field, value, previous = describe(index, raw_step)
        if not isinstance(field, str) or field not in state:
            problems.append(f"step {index}: unknown field {field!r}")
            continue
        if value is missing:
            problems.append(f"step {index}: no target value given for {field!r}")
            continue
        if previous is not missing and not same_value(previous, state[field]):
            problems.append(
                f"step {index}: expected to start from {previous!r} but the "
                f"current value of {field!r} is {state[field]!r}"
            )
        if allowed_values is not None:
            domain = list(allowed_values.get(field, ()))
            domain.extend(transitions.get(field, ()))
            if not domain:
                problems.append(f"step {index}: field {field!r} has no allowed values")
                continue
            if not any(same_value(value, allowed) for allowed in domain):
                problems.append(
                    f"step {index}: value {value!r} is not allowed for field "
                    f"{field!r}"
                )
        state[field] = value
        violations = check(state, exprs)
        if violations:
            problems.append(
                f"step {index}: changing {field!r} to {value!r} violates "
                + "; ".join(violations)
            )
    return tuple(problems)
