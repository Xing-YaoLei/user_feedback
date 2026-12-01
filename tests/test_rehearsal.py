"""Local, repeatable assertions for config_rehearsal.

Run from the project root with:

    python3 -B -m unittest discover -s tests -v
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from config_rehearsal import (  # noqa: E402
    ConfigError,
    SearchLimitExceeded,
    Step,
    all_of,
    any_of,
    check,
    eq,
    field,
    from_specs,
    gt,
    implies,
    le,
    lt,
    negate,
    neq,
    rehearse,
    verify_steps,
)


def _step_fields(plan):
    return [step.field for step in plan.steps]


def _replay(initial, steps):
    state = dict(initial)
    path = [dict(state)]
    for step in steps:
        state[step.field] = step.value
        path.append(dict(state))
    return path


# ---------------------------------------------------------------------------
# Constraint semantics
# ---------------------------------------------------------------------------


class ConstraintSemanticsTests(unittest.TestCase):
    def test_equality_and_inequality(self):
        config = {"a": 1, "b": 2, "d": 1}
        self.assertEqual(check(config, [eq("a", 1)]), ())
        self.assertEqual(check(config, [neq("a", 2)]), ())
        self.assertEqual(check(config, [eq("a", field("d"))]), ())
        self.assertEqual(check(config, [neq("a", field("b"))]), ())
        self.assertEqual(check(config, [eq("a", field("b"))]), ("a == b",))

    def test_booleans_are_not_ints(self):
        self.assertEqual(check({"a": True}, [eq("a", 1)]), ("a == 1",))
        self.assertEqual(check({"a": False}, [eq("a", 0)]), ("a == 0",))
        self.assertEqual(check({"a": True}, [eq("a", True)]), ())
        self.assertEqual(check({"a": True, "b": 1}, [eq("a", field("b"))]), ("a == b",))

    def test_comparisons_with_literals_and_fields(self):
        config = {"a": 1, "b": 5}
        self.assertEqual(check(config, [lt("a", 5), le("b", 5)]), ())
        self.assertEqual(check(config, [gt("a", 1)]), ("a > 1",))
        self.assertEqual(check(config, [lt("a", field("b"))]), ())
        self.assertEqual(check(config, [gt("a", field("b"))]), ("a > b",))

    def test_comparison_on_incompatible_values_is_an_input_error(self):
        with self.assertRaises(ConfigError):
            check({"a": "x", "b": 1}, [lt("a", field("b"))])

    def test_all_any_negation_implication(self):
        config = {"mode": "on", "level": 3}
        both = all_of(neq("mode", "off"), gt("level", 0))
        either = any_of(eq("mode", "on"), gt("level", 100))
        negated = negate(eq("level", 3))
        conditional = implies(eq("mode", "on"), gt("level", 2))

        self.assertEqual(check(config, [both, either, conditional]), ())
        self.assertEqual(check(config, [negated]), ("not(level == 3)",))
        self.assertEqual(
            check({"mode": "off", "level": 0}, [both]),
            ("all(mode != 'off', level > 0)",),
        )
        self.assertEqual(
            check({"mode": "on", "level": 1}, [conditional]),
            ("if mode == 'on' then level > 2",),
        )

    def test_from_specs_matches_programmatic_builders(self):
        specs = [
            {"type": "eq", "left": "a", "right": {"field": "b"}},
            {"type": "neq", "left": "a", "right": 2},
            {
                "type": "all",
                "items": [
                    {"type": "gt", "left": "level", "right": 0},
                    {
                        "type": "implies",
                        "if": {"type": "eq", "left": "mode", "right": "off"},
                        "then": {"type": "eq", "left": "level", "right": 0},
                    },
                ],
            },
        ]
        exprs = from_specs(specs)
        self.assertEqual(exprs[0], eq("a", field("b")))
        self.assertEqual(exprs[1], neq("a", 2))
        config = {"a": 1, "b": 1, "level": 2, "mode": "on"}
        self.assertEqual(check(config, exprs), ())

    def test_from_spec_rejects_malformed_specs(self):
        with self.assertRaises(ConfigError):
            from_specs([{"type": "wat", "left": "a", "right": 1}])
        with self.assertRaises(ConfigError):
            from_specs([{"type": "eq", "left": "a"}])
        with self.assertRaises(ConfigError):
            from_specs([{"type": "not"}])
        with self.assertRaises(ConfigError):
            from_specs([{"type": "implies", "if": {"type": "eq", "left": "a", "right": 1}}])

    def test_constraint_over_missing_field_is_an_input_error(self):
        with self.assertRaises(ConfigError):
            check({"a": 1}, [eq("missing_field", 1)])


# ---------------------------------------------------------------------------
# Minimal plans and tie-breaking
# ---------------------------------------------------------------------------


class MinimalPlanTests(unittest.TestCase):
    def test_independent_changes_are_one_step_each(self):
        plan = rehearse(
            initial={"a": 1, "b": 2},
            target={"a": 2, "b": 3},
            allowed_values={"a": [1, 2], "b": [2, 3]},
            constraints=[neq("a", field("b"))],
        )
        self.assertTrue(plan.feasible)
        self.assertEqual(len(plan.steps), 2)
        # b must move first: a -> 2 while b == 2 would collide.
        self.assertEqual(_step_fields(plan), ["b", "a"])
        self.assertEqual(plan.states[0], {"a": 1, "b": 2})
        self.assertEqual(plan.states[-1], {"a": 2, "b": 3})
        for state in plan.states:
            self.assertNotEqual(state["a"], state["b"])

    def test_already_at_target_is_zero_steps(self):
        plan = rehearse(
            initial={"a": 1},
            target={"a": 1},
            allowed_values={"a": [1, 2]},
            constraints=[eq("a", 1)],
        )
        self.assertTrue(plan.feasible)
        self.assertEqual(plan.steps, ())
        self.assertEqual(plan.required_changes, ())
        self.assertEqual(plan.states, ({"a": 1},))

    def test_direct_step_is_preferred_over_detour(self):
        plan = rehearse(
            initial={"n": 1},
            target={"n": 3},
            allowed_values={"n": [1, 2, 3]},
            constraints=[lt("n", 5)],
        )
        self.assertTrue(plan.feasible)
        self.assertEqual(len(plan.steps), 1)
        self.assertEqual(plan.steps[0].value, 3)

    def test_tie_break_prefers_first_declared_field(self):
        plan = rehearse(
            initial={"a": 0, "b": 0},
            target={"a": 1, "b": 1},
            allowed_values={"a": [0, 1], "b": [0, 1]},
            constraints=[],
        )
        self.assertTrue(plan.feasible)
        self.assertEqual(len(plan.steps), 2)
        # Both orders are equally short; the declaration order of fields wins.
        self.assertEqual(_step_fields(plan), ["a", "b"])

    def test_value_order_breaks_equal_length_ties(self):
        plan = rehearse(
            initial={"a": 0, "b": 3},
            target={"a": 1, "b": 2},
            allowed_values={"a": [0, 1], "b": [2, 3]},
            constraints=[neq("a", field("b"))],
        )
        self.assertTrue(plan.feasible)
        self.assertEqual(len(plan.steps), 2)
        # Both orders are legal and equally short; field order picks a first.
        self.assertEqual(
            [(s.field, s.value) for s in plan.steps],
            [("a", 1), ("b", 2)],
        )
        for state in plan.states:
            self.assertNotEqual(state["a"], state["b"])

    def test_field_declaration_order_controls_tie_break(self):
        common = dict(
            initial={"a": 0, "b": 0},
            target={"a": 1, "b": 1},
            constraints=[],
        )
        first_a = rehearse(
            allowed_values={"a": [0, 1], "b": [0, 1]}, **common
        )
        first_b = rehearse(
            allowed_values={"b": [0, 1], "a": [0, 1]}, **common
        )
        self.assertEqual(_step_fields(first_a), ["a", "b"])
        self.assertEqual(_step_fields(first_b), ["b", "a"])


# ---------------------------------------------------------------------------
# Swaps with distinctness (the "spare value" case)
# ---------------------------------------------------------------------------


class SwapTests(unittest.TestCase):
    def test_swap_needs_transition_value_when_always_distinct(self):
        plan = rehearse(
            initial={"a": 1, "b": 2},
            target={"a": 2, "b": 1},
            allowed_values={"a": [1, 2], "b": [1, 2]},
            constraints=[neq("a", field("b"))],
            transition_values={"a": [0], "b": [0]},
        )
        self.assertTrue(plan.feasible)
        self.assertEqual(len(plan.steps), 3)
        # The spare 0 must be used; a direct swap would make a == b.
        self.assertIn(0, [step.value for step in plan.steps])
        for state in plan.states:
            self.assertNotEqual(state["a"], state["b"])
        self.assertEqual(plan.states[-1], {"a": 2, "b": 1})

    def test_swap_without_spare_value_is_infeasible_and_diagnosed(self):
        plan = rehearse(
            initial={"a": 1, "b": 2},
            target={"a": 2, "b": 1},
            allowed_values={"a": [1, 2], "b": [1, 2]},
            constraints=[neq("a", field("b"))],
        )
        self.assertFalse(plan.feasible)
        self.assertEqual(plan.required_changes, ("a", "b"))
        self.assertEqual(plan.blocked_fields, ("a", "b"))
        for name in ("a", "b"):
            self.assertIn("a != b", plan.blocking_constraints[name])
        # No spare value means the only reachable legal state is the start.
        self.assertEqual([dict(state) for state in plan.settled_states], [{"a": 1, "b": 2}])
        self.assertIn("transition values", plan.message)

    def test_swapping_using_an_existing_value_is_found_without_extra_spare(self):
        # b may temporarily take 3, which is already a declared value of b, so
        # no transition value is needed.
        plan = rehearse(
            initial={"a": 1, "b": 2},
            target={"a": 2, "b": 3},
            allowed_values={"a": [1, 2], "b": [2, 3]},
            constraints=[neq("a", field("b"))],
            transition_values={"a": [0]},
        )
        self.assertTrue(plan.feasible)
        self.assertEqual(len(plan.steps), 2)
        self.assertEqual(plan.states, ({"a": 1, "b": 2}, {"a": 1, "b": 3}, {"a": 2, "b": 3}))

    def test_three_way_cycle_uses_spare_value(self):
        plan = rehearse(
            initial={"a": 1, "b": 2, "c": 3},
            target={"a": 2, "b": 3, "c": 1},
            allowed_values={"a": [1, 2, 3], "b": [1, 2, 3], "c": [1, 2, 3]},
            constraints=[neq("a", field("b")), neq("b", field("c")), neq("a", field("c"))],
            transition_values={"a": [0], "b": [0], "c": [0]},
        )
        self.assertTrue(plan.feasible)
        self.assertEqual(plan.states[-1], {"a": 2, "b": 3, "c": 1})
        for state in plan.states:
            self.assertEqual(len({state["a"], state["b"], state["c"]}), 3)

    def test_transition_values_can_be_disabled(self):
        plan = rehearse(
            initial={"a": 1, "b": 2},
            target={"a": 2, "b": 1},
            allowed_values={"a": [1, 2], "b": [1, 2]},
            constraints=[neq("a", field("b"))],
            transition_values={"a": [0], "b": [0]},
            allow_transition_values=False,
        )
        self.assertFalse(plan.feasible)
        self.assertEqual(plan.blocked_fields, ("a", "b"))

    def test_transition_value_cannot_be_the_final_target(self):
        with self.assertRaises(ConfigError):
            rehearse(
                initial={"a": 1},
                target={"a": 5},
                allowed_values={"a": [1, 2]},
                constraints=[],
                transition_values={"a": [5]},
            )


# ---------------------------------------------------------------------------
# Infeasibility diagnosis
# ---------------------------------------------------------------------------


class InfeasibleDiagnosisTests(unittest.TestCase):
    def test_target_that_violates_constraints_is_reported(self):
        plan = rehearse(
            initial={"a": 0},
            target={"a": 5},
            allowed_values={"a": [0, 5]},
            constraints=[gt("a", 0), lt("a", 5)],
        )
        self.assertFalse(plan.feasible)
        self.assertEqual(plan.target_violations, ("a < 5",))
        self.assertEqual(plan.blocked_fields, ("a",))
        self.assertIn("a < 5", plan.blocking_constraints["a"])
        # a = 0 violates a > 0, so there is no legal place to pause at all.
        self.assertEqual(plan.settled_states, ())
        self.assertEqual(plan.initial_violations, ("a > 0",))
        self.assertIn("target itself violates", plan.message)
    def test_field_blocked_by_a_conditional(self):
        plan = rehearse(
            initial={"mode": "safe", "power": 1},
            target={"mode": "turbo", "power": 2},
            allowed_values={"mode": ["safe", "turbo"], "power": [1, 2]},
            constraints=[implies(eq("mode", "turbo"), eq("power", 1))],
        )
        self.assertFalse(plan.feasible)
        self.assertEqual(plan.required_changes, ("mode", "power"))
        # 'turbo' alone is reachable, but never together with power == 2, and
        # power == 2 never coexists with the target mode, so both fields are
        # blocked in the reachable-state sense.
        reason = "if mode == 'turbo' then power == 1"
        self.assertEqual(plan.target_violations, (reason,))
        self.assertEqual(plan.blocked_fields, ("mode", "power"))
        self.assertIn(reason, plan.blocking_constraints["power"])
        self.assertIn("turbo", [state["mode"] for state in plan.settled_states])
        self.assertIn("Jointly blocked", plan.message)

    def test_field_that_never_reaches_target_value_is_blocked(self):
        plan = rehearse(
            initial={"a": 1, "b": 1},
            target={"a": 2, "b": 2},
            allowed_values={"a": [1, 2], "b": [1, 2]},
            constraints=[eq("a", 1), neq("a", field("b"))],
        )
        self.assertFalse(plan.feasible)
        # a is individually pinned by a == 1, so a's target of 2 is blocked.
        # b *can* reach 2 (a stays 1 and b becomes 2 is legal).
        self.assertEqual(plan.blocked_fields, ("a",))
        self.assertIn("a == 1", plan.blocking_constraints["a"])
        self.assertIn(
            {"a": 1, "b": 2},
            [dict(state) for state in plan.settled_states],
        )

    def test_initial_violation_can_be_left_by_one_legal_step(self):
        plan = rehearse(
            initial={"a": 3},
            target={"a": 1},
            allowed_values={"a": [1, 2, 3]},
            constraints=[le("a", 2)],
        )
        self.assertTrue(plan.feasible)
        self.assertEqual(plan.initial_violations, ("a <= 2",))
        self.assertEqual(len(plan.steps), 1)
        self.assertIn("current state", plan.message)
        self.assertEqual(check(plan.states[-1], [le("a", 2)]), ())

    def test_no_legal_step_out_of_an_illegal_start(self):
        plan = rehearse(
            initial={"a": 10, "b": 1},
            target={"a": 1, "b": 2},
            allowed_values={"a": [1, 10], "b": [1, 2]},
            constraints=[le("a", 2), neq("a", field("b"))],
        )
        # Every single-field step from the start violates a <= 2, so the only
        # reachable state is the (illegal) start, and both required fields
        # are blocked.
        self.assertFalse(plan.feasible)
        self.assertEqual(plan.required_changes, ("a", "b"))
        self.assertEqual(plan.blocked_fields, ("a", "b"))
        self.assertEqual(plan.settled_states, ())
        # Every single move out of the (illegal) start is blocked by one of
        # these; each field lists the constraint that stops it from landing.
        self.assertTrue(
            "a <= 2" in plan.blocking_constraints["a"]
            or "a != b" in plan.blocking_constraints["a"]
        )
        self.assertTrue(
            "a <= 2" in plan.blocking_constraints["b"]
            or "a != b" in plan.blocking_constraints["b"]
        )


# ---------------------------------------------------------------------------
# Verification and input validation
# ---------------------------------------------------------------------------


class VerifyStepsTests(unittest.TestCase):
    def test_good_path_passes(self):
        steps = [Step("a", 2, 1), Step("b", 3, 2)]
        problems = verify_steps(
            {"a": 1, "b": 2},
            steps,
            [le("a", 2), le("b", 3)],
            allowed_values={"a": [1, 2], "b": [2, 3]},
        )
        self.assertEqual(problems, ())

    def test_bad_path_is_reported(self):
        problems = verify_steps(
            {"a": 1, "b": 2},
            [Step("a", 2, 1)],
            [neq("a", field("b"))],
        )
        self.assertEqual(len(problems), 1)
        self.assertIn("violates", problems[0])

    def test_mapping_steps_and_domain_checks(self):
        problems = verify_steps(
            {"a": 1},
            [{"field": "a", "to": 9}],
            [],
            allowed_values={"a": [1, 2]},
        )
        self.assertIn("not allowed", problems[0])

    def test_transition_values_are_accepted_by_verify(self):
        problems = verify_steps(
            {"a": 1},
            [{"field": "a", "to": 0}, {"field": "a", "to": 2}],
            [],
            allowed_values={"a": [1, 2]},
            transition_values={"a": [0]},
        )
        self.assertEqual(problems, ())
        problems = verify_steps(
            {"a": 1},
            [{"field": "a", "to": 0}],
            [],
            allowed_values={"a": [1, 2]},
            transition_values={"a": [0]},
            allow_transition_values=False,
        )
        self.assertIn("not allowed", problems[0])

    def test_stale_previous_value_is_reported(self):
        problems = verify_steps(
            {"a": 2}, [Step("a", 3, 1)], [], allowed_values={"a": [1, 2, 3]}
        )
        self.assertIn("expected to start from", problems[0])

    def test_missing_target_value_is_reported(self):
        problems = verify_steps({"a": 1}, [{"field": "a"}], [])
        self.assertIn("no target value", problems[0])

    def test_unknown_step_field_is_reported(self):
        problems = verify_steps({"a": 1}, [{"field": "z", "to": 2}], [])
        self.assertIn("unknown field", problems[0])

    def test_planner_plan_verifies_cleanly(self):
        plan = rehearse(
            initial={"a": 1, "b": 2},
            target={"a": 2, "b": 1},
            allowed_values={"a": [1, 2], "b": [1, 2]},
            constraints=[neq("a", field("b"))],
            transition_values={"a": [0], "b": [0]},
        )
        self.assertTrue(plan.feasible)
        self.assertEqual(
            verify_steps(
                {"a": 1, "b": 2},
                plan.steps,
                [neq("a", field("b"))],
                allowed_values={"a": [1, 2], "b": [1, 2]},
                transition_values={"a": [0], "b": [0]},
            ),
            (),
        )
        self.assertEqual(_replay({"a": 1, "b": 2}, plan.steps), list(plan.states))


class InputValidationTests(unittest.TestCase):
    def test_unknown_fields_rejected(self):
        with self.assertRaises(ConfigError):
            rehearse({"a": 1}, {"a": 1, "z": 2}, {"a": [1]})
        with self.assertRaises(ConfigError):
            rehearse({"a": 1}, {"a": 1}, {"a": [1]}, [eq("a", field("z"))])
        with self.assertRaises(ConfigError):
            rehearse({"a": 1}, {"a": 1}, {"a": [1]}, [], {"b": [0]})

    def test_empty_domains_rejected(self):
        with self.assertRaises(ConfigError):
            rehearse({"a": 1}, {"a": 1}, {"a": []})

    def test_bad_state_limit_rejected(self):
        with self.assertRaises(ConfigError):
            rehearse({"a": 1}, {"a": 1}, {"a": [1]}, state_limit=0)

    def test_state_limit_exceeded(self):
        kwargs = dict(
            initial={"a": 1, "b": 1, "c": 1, "d": 1},
            target={"a": 2, "b": 2, "c": 2, "d": 2},
            allowed_values={name: list(range(1, 5)) for name in "abcd"},
            constraints=[],
        )
        with self.assertRaises(SearchLimitExceeded):
            rehearse(**kwargs, state_limit=1)

    def test_duplicate_values_collapse(self):
        plan = rehearse(
            initial={"a": 1},
            target={"a": 2},
            allowed_values={"a": [1, 1, 2, 2, 3]},
            constraints=[],
        )
        self.assertTrue(plan.feasible)
        self.assertEqual(len(plan.steps), 1)


class DeterminismTests(unittest.TestCase):
    def test_repeated_runs_are_identical(self):
        kwargs = dict(
            initial={"a": 1, "b": 2, "c": 3},
            target={"a": 3, "b": 1, "c": 2},
            allowed_values={"a": [1, 2, 3], "b": [1, 2, 3], "c": [1, 2, 3]},
            constraints=[neq("a", field("b")), neq("b", field("c"))],
            transition_values={name: [0] for name in "abc"},
        )
        first = rehearse(**kwargs).to_dict()
        second = rehearse(**kwargs).to_dict()
        self.assertEqual(first, second)

    def test_plan_to_dict_is_json_serialisable(self):
        plan = rehearse(
            initial={"a": 1},
            target={"a": 2},
            allowed_values={"a": [1, 2]},
            constraints=[],
        )
        json.dumps(plan.to_dict())
        self.assertEqual(
            plan.to_dict()["steps"], [{"step": 1, "field": "a", "from": 1, "to": 2}]
        )


# ---------------------------------------------------------------------------
# CLI smoke test
# ---------------------------------------------------------------------------


class CliTests(unittest.TestCase):
    def _run(self, document):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "request.json")
            with open(path, "w", encoding="utf-8") as handle:
                json.dump(document, handle)
            env = dict(os.environ)
            env["PYTHONPATH"] = ROOT
            return subprocess.run(
                [sys.executable, "-B", "-m", "config_rehearsal", path],
                cwd=ROOT,
                capture_output=True,
                text=True,
                env=env,
                check=False,
            )

    def test_cli_round_trip(self):
        document = {
            "allowed_values": {"a": [1, 2], "b": [1, 2]},
            "initial": {"a": 1, "b": 2},
            "target": {"a": 2, "b": 1},
            "constraints": [{"type": "neq", "left": "a", "right": {"field": "b"}}],
            "transition_values": {"a": [0], "b": [0]},
            "verify": True,
        }
        result = self._run(document)
        self.assertEqual(result.returncode, 0, result.stderr)
        payload = json.loads(result.stdout)
        self.assertTrue(payload["feasible"])
        self.assertEqual(len(payload["steps"]), 3)
        self.assertIn("self-check", result.stderr)

    def test_cli_infeasible_returns_one(self):
        document = {
            "allowed_values": {"a": [1, 2]},
            "initial": {"a": 1},
            "target": {"a": 2},
            "constraints": [{"type": "eq", "left": "a", "right": 1}],
            "verify": True,
        }
        result = self._run(document)
        self.assertEqual(result.returncode, 1)
        payload = json.loads(result.stdout)
        self.assertFalse(payload["feasible"])
        self.assertEqual(payload["blocked_fields"], ["a"])
        self.assertIn("self-check skipped", result.stderr)

    def test_cli_rejects_bad_document(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "request.json")
            with open(path, "w", encoding="utf-8") as handle:
                handle.write("{not json")
            env = dict(os.environ)
            env["PYTHONPATH"] = ROOT
            result = subprocess.run(
                [sys.executable, "-B", "-m", "config_rehearsal", path],
                cwd=ROOT,
                capture_output=True,
                text=True,
                env=env,
                check=False,
            )
        self.assertEqual(result.returncode, 2)
        self.assertIn("invalid rehearsal request", result.stderr)


if __name__ == "__main__":
    unittest.main()
