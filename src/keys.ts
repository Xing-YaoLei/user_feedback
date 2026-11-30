/**
 * Structural keys used for interning.
 *
 * Atom keys are unique per predicate. Composite keys use interned child ids
 * rather than recursively expanded strings, so the total size of the graph's
 * keys stays linear in the number of graph nodes and edges; alternating deep
 * AND/OR nesting therefore cannot cause exponential key growth.
 *
 * Array quantifiers are the one place where a structural key is built from a
 * whole subtree: their subconditions carry element-relative paths and are
 * therefore kept together as a self-contained group instead of being interned
 * as top-level atoms. `exprKey` is memo-free but each subtree is serialized
 * once, so the key is linear in that subtree's size.
 */

import type { ArrayQuantifier, Expr, FieldPath } from "./types.ts";

export const pathKey = (path: FieldPath): string => JSON.stringify(path);

export const pathFromKey = (key: string): FieldPath => JSON.parse(key) as FieldPath;

export const atomKey = (expr: Expr): string => {
  switch (expr.op) {
    case "exists":
      return JSON.stringify(["exists", expr.path]);
    case "eq":
      return JSON.stringify(["eq", expr.path, expr.value]);
    case "range":
      return JSON.stringify(["range", expr.path, expr.min, expr.max]);
    case "prefix":
      return JSON.stringify(["prefix", expr.path, expr.prefix]);
    default:
      throw new TypeError(`not an atomic condition: ${(expr as Expr).op}`);
  }
};

/**
 * Canonical structural key for any expression subtree. Quantifier aliases all
 * collapse to `some`, so `some`, `elemMatch` and `arraySome` share storage.
 */
export const exprKey = (expr: Expr): string => {
  switch (expr.op) {
    case "const":
      return JSON.stringify(["const", expr.value]);
    case "exists":
    case "eq":
    case "range":
    case "prefix":
      return atomKey(expr);
    case "some":
    case "elemMatch":
    case "arraySome":
      return arrayAtomKey(expr);
    case "not":
      return JSON.stringify(["not", exprKey(expr.child)]);
    case "and":
    case "or":
      return JSON.stringify([expr.op, expr.children.map(exprKey)]);
    default: {
      const unreachable: never = expr;
      throw new TypeError(`unknown expression ${JSON.stringify(unreachable)}`);
    }
  }
};

/** Canonical key for an array quantifier group, independent of the alias. */
export const arrayAtomKey = (expr: ArrayQuantifier): string =>
  JSON.stringify(["some", expr.path, expr.children.map(exprKey)]);

export const constKey = (value: boolean): string => (value ? "\u0002const:true" : "\u0002const:false");

export const notKey = (childId: number): string => `not#${childId}`;

export const junctionKey = (op: "and" | "or", childIds: readonly number[]): string =>
  `${op}#${childIds.join(",")}`;
