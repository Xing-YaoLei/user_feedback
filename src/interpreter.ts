/**
 * Direct interpreter: the reference semantic implementation.
 *
 * It walks the expression tree per event and resolves every path, which is
 * exactly the naive baseline the indexed router is compared against. The
 * router must produce the same set of subscription ids for every event.
 *
 * Array quantifiers are evaluated here as the authoritative semantics: the
 * value at `path` must be an array, and some single object element must satisfy
 * every subcondition with paths resolved relative to that element. The same
 * element is used for the whole group, so conditions never "borrow" different
 * elements to jointly succeed.
 */

import { lookup, lookupPresent, resolveScalar, scalarEquals, MISSING } from "./path.ts";
import { isArrayQuantifier, isObjectElement } from "./types.ts";
import type { Expr, FieldPath, JsonPrimitive, Predicate } from "./types.ts";

export const matchesExpr = (expr: Expr, event: unknown): boolean => {
  switch (expr.op) {
    case "const":
      return expr.value;
    case "exists":
      return lookupPresent(event, expr.path);
    case "eq":
    case "range":
    case "prefix":
      return matchesPredicate(expr, event);
    case "some":
    case "elemMatch":
    case "arraySome":
      return matchesArrayQuantifier(expr.path, expr.children, event);
    case "not":
      return !matchesExpr(expr.child, event);
    case "and": {
      for (const child of expr.children) {
        if (!matchesExpr(child, event)) return false;
      }
      return true;
    }
    case "or": {
      for (const child of expr.children) {
        if (matchesExpr(child, event)) return true;
      }
      return false;
    }
  }
};

/**
 * Evaluate a group of subconditions existentially over the array at `path`.
 *
 * Missing path, non-array value, empty array, and arrays with no object
 * elements all yield `false`. Non-object elements are skipped, not treated as
 * errors. An empty `children` list is vacuously satisfied by every object
 * element, mirroring the interpreter's empty-`and` behaviour, so it is true
 * exactly when the array contains at least one object.
 */
export const matchesArrayQuantifier = (
  path: FieldPath,
  children: readonly Expr[],
  context: unknown,
): boolean => {
  const value = lookup(context, path);
  if (value === MISSING || !Array.isArray(value)) return false;
  for (const element of value) {
    if (!isObjectElement(element)) continue;
    let ok = true;
    for (const child of children) {
      if (!matchesExpr(child, element)) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
};

export const matchesPredicate = (predicate: Predicate, event: unknown): boolean => {
  const resolved = resolveScalar(event, predicate.path);
  if (resolved === undefined) return false;
  const value: JsonPrimitive = resolved.value;
  switch (predicate.op) {
    case "exists":
      return true;
    case "eq":
      return scalarEquals(value, predicate.value);
    case "range":
      return (
        resolved.kind === "number" &&
        Number.isInteger(value as number) &&
        (predicate.min === null || (value as number) >= predicate.min) &&
        (predicate.max === null || (value as number) <= predicate.max)
      );
    case "prefix":
      return resolved.kind === "string" && (value as string).startsWith(predicate.prefix);
  }
};

export { MISSING, isArrayQuantifier };
