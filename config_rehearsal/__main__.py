"""Command line entry point for the configuration rehearsal planner.

Usage::

    python3 -m config_rehearsal plan.json

The input document is::

    {
      "allowed_values": {"field": ["value", ...]},
      "initial": {...},
      "target": {...},
      "constraints": [ ...specs... ],
      "transition_values": {"field": ["value", ...]},
      "state_limit": 200000,
      "verify": true
    }

``verify: true`` re-checks every planned step independently and exits with
code 3 if the path is inconsistent.

Exit codes: 0 = feasible plan, 1 = infeasible (explanation printed),
2 = malformed input.
"""

from __future__ import annotations

import json
import sys
from typing import Any

from .constraints import ConfigError, from_specs
from .planner import SearchLimitExceeded, rehearse, verify_steps


def _load(path: str) -> dict[str, Any]:
    try:
        with open(path, "r", encoding="utf-8") as handle:
            document = json.load(handle)
    except OSError as exc:
        raise ConfigError(f"cannot read {path!r}: {exc}") from exc
    except json.JSONDecodeError as exc:
        raise ConfigError(f"{path!r} is not valid JSON: {exc}") from exc
    if not isinstance(document, dict):
        raise ConfigError("the rehearsal document must be a JSON object")
    return document


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if not args or args[0] in ("-h", "--help"):
        print(__doc__.strip())
        return 0 if args else 2
    if len(args) != 1:
        print("expected exactly one input file", file=sys.stderr)
        return 2
    try:
        document = _load(args[0])
        missing = [
            key
            for key in ("allowed_values", "initial", "target")
            if key not in document
        ]
        if missing:
            raise ConfigError("missing required key(s): " + ", ".join(missing))
        unknown = set(document) - {
            "allowed_values",
            "initial",
            "target",
            "constraints",
            "transition_values",
            "allow_transition_values",
            "state_limit",
            "verify",
        }
        if unknown:
            raise ConfigError("unknown key(s): " + ", ".join(sorted(unknown)))
        available = document["allowed_values"]
        if not isinstance(available, dict):
            raise ConfigError("'allowed_values' must be a JSON object")
        if (not isinstance(document["initial"], dict)) or (
            not isinstance(document["target"], dict)
        ):
            raise ConfigError("'initial' and 'target' must be JSON objects")
        for name, values in available.items():
            if not isinstance(values, list):
                raise ConfigError(
                    f"'allowed_values' for field {name!r} must be a JSON array"
                )
        transition = document.get("transition_values")
        if transition is not None:
            if not isinstance(transition, dict):
                raise ConfigError("'transition_values' must be a JSON object")
            for name, values in transition.items():
                if not isinstance(values, list):
                    raise ConfigError(
                        f"'transition_values' for field {name!r} must be a JSON array"
                    )
        constraints = document.get("constraints", [])
        if not isinstance(constraints, list):
            raise ConfigError("'constraints' must be a JSON array")
        options: dict[str, Any] = {}
        if "state_limit" in document:
            limit = document["state_limit"]
            if isinstance(limit, bool) or not isinstance(limit, int):
                raise ConfigError("'state_limit' must be an integer")
            options["state_limit"] = limit
        allow_transitions = document.get("allow_transition_values", True)
        if not isinstance(allow_transitions, bool):
            raise ConfigError("'allow_transition_values' must be true or false")
        audit = document.get("verify", False)
        if not isinstance(audit, bool):
            raise ConfigError("'verify' must be true or false")
        plan = rehearse(
            initial=document["initial"],
            target=document["target"],
            allowed_values=available,
            constraints=from_specs(constraints),
            transition_values=transition,
            allow_transition_values=allow_transitions,
            **options,
        )
        problems = (
            verify_steps(
                document["initial"],
                plan.steps,
                from_specs(constraints),
                allowed_values=available,
                transition_values=transition,
                allow_transition_values=allow_transitions,
            )
            if audit and plan.feasible
            else ()
        )
    except SearchLimitExceeded as exc:
        print(f"search limit exceeded: {exc}", file=sys.stderr)
        return 2
    except ConfigError as exc:
        print(f"invalid rehearsal request: {exc}", file=sys.stderr)
        return 2

    print(json.dumps(plan.to_dict(), ensure_ascii=False, indent=2))
    if audit:
        if not plan.feasible:
            print("self-check skipped: no feasible path to verify", file=sys.stderr)
        elif problems:
            print(
                "self-check failed:\n" + "\n".join(problems), file=sys.stderr
            )
            return 3
        else:
            print(
                "self-check: every step preserves the constraints", file=sys.stderr
            )
    return 0 if plan.feasible else 1


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
