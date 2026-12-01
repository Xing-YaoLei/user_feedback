"""Configuration rehearsal: plan legal, minimal single-field config changes."""

from .constraints import (
    ConfigError,
    Constraint,
    FieldRef,
    all_of,
    any_of,
    check,
    eq,
    field,
    from_spec,
    from_specs,
    ge,
    gt,
    implies,
    le,
    lt,
    negate,
    neq,
)
from .planner import (
    DEFAULT_STATE_LIMIT,
    RehearsalPlan,
    SearchLimitExceeded,
    Step,
    rehearse,
    verify_steps,
)

__all__ = [
    "ConfigError",
    "Constraint",
    "FieldRef",
    "all_of",
    "any_of",
    "check",
    "eq",
    "field",
    "from_spec",
    "from_specs",
    "ge",
    "gt",
    "implies",
    "le",
    "lt",
    "negate",
    "neq",
    "DEFAULT_STATE_LIMIT",
    "RehearsalPlan",
    "SearchLimitExceeded",
    "Step",
    "rehearse",
    "verify_steps",
]

__version__ = "1.0.0"
