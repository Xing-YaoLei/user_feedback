/**
 * Condition evaluation and raw-argument narrowing.
 *
 * A condition is `{ variable, equals }`. `include` permits expansion only
 * when the binding equals the expected literal; `skip` suppresses expansion
 * only when it does. An unbound variable satisfies neither, so a condition can
 * never smuggle in an unbound argument.
 */

import type {
  ArgumentInput,
  ArgumentValue,
  Condition,
  SelectionNode,
  VariableBindings,
} from './types.ts';

/** Whether a value is a plain literal argument value. */
export function isLiteralValue(value: unknown): value is ArgumentValue {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

/** Whether a raw argument value is a variable reference. */
export function isVariableReference(value: unknown): value is { readonly $var: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    '$var' in (value as Record<string, unknown>)
  );
}

/** Own-property membership, so prototype keys are never treated as bindings. */
export function hasBinding(variables: VariableBindings, name: string): boolean {
  return Object.prototype.hasOwnProperty.call(variables, name);
}

/** Evaluate a single condition against bound variables. */
export function conditionHolds(
  condition: Condition | undefined,
  variables: VariableBindings,
): boolean {
  if (condition === undefined) return false;
  if (!hasBinding(variables, condition.variable)) return false;
  return variables[condition.variable] === condition.equals;
}

/**
 * Whether a node should be expanded given the bound variables.
 *
 * - No conditions: always expanded.
 * - `include` present: must hold.
 * - `skip` present: must not hold.
 * - Both present: include must hold and skip must not hold.
 */
export function nodeIsIncluded(node: SelectionNode, variables: VariableBindings): boolean {
  if (node.include !== undefined && !conditionHolds(node.include, variables)) {
    return false;
  }
  if (node.skip !== undefined && conditionHolds(node.skip, variables)) {
    return false;
  }
  return true;
}

/** Human-readable type tag, used in identity keys and diagnostics. */
export function valueTypeTag(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}
