/**
 * Public value and expression types for the content-routing event bus.
 *
 * The module is dependency-free and runs directly on Node's built-in
 * TypeScript type stripping, so no compilation step is required.
 */

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

/**
 * Semantic kind of a scalar. `null` is its own kind, which is what keeps an
 * explicitly `null` field distinct from a missing one.
 */
export type ScalarKind = "null" | "boolean" | "number" | "string";

export type FieldPath = string[];

export type Predicate =
  /** True when the path exists, whatever the value (including `null`). */
  | { op: "exists"; path: FieldPath }
  /** True when the path holds a scalar of the same JSON type and value. */
  | { op: "eq"; path: FieldPath; value: JsonPrimitive }
  /** True when the path holds an integer inside the inclusive range. */
  | { op: "range"; path: FieldPath; min: number | null; max: number | null }
  /** True when the path holds a string starting with `prefix`. */
  | { op: "prefix"; path: FieldPath; prefix: string };

/**
 * Ops accepted for an existential array quantifier. `some` is canonical;
 * `elemMatch` and `arraySome` are accepted aliases so callers coming from
 * document-query habits do not have to guess the name.
 */
export type ArrayQuantifierOp = "some" | "elemMatch" | "arraySome";

/**
 * True when the array at `path` (absolute, relative to the current scope root)
 * has at least one *object* element that satisfies every subcondition.
 *
 * Each subcondition's path is relative to that element, and all subconditions
 * in one group are evaluated against the same element: two conditions can
 * never be satisfied by two different elements.
 *
 * A missing value, a non-array value, an empty array, or an array containing
 * only non-object elements makes the whole quantifier false. Non-object
 * elements are skipped rather than rejected, so `[null, {sku:"A"}]` still
 * matches a group satisfied by the object. An empty `children` list is
 * vacuously satisfied by every object element, matching `and` semantics.
 */
export type ArrayQuantifier = {
  op: ArrayQuantifierOp;
  path: FieldPath;
  children: Expr[];
};

export type Expr =
  | Predicate
  | ArrayQuantifier
  | { op: "not"; child: Expr }
  | { op: "and"; children: Expr[] }
  | { op: "or"; children: Expr[] }
  | { op: "const"; value: boolean };

export type Subscription = {
  id: string;
  expr: Expr;
};

export const isPredicate = (expr: Expr): expr is Predicate =>
  expr.op === "exists" || expr.op === "eq" || expr.op === "range" || expr.op === "prefix";

export const ARRAY_QUANTIFIER_OPS: readonly ArrayQuantifierOp[] = ["some", "elemMatch", "arraySome"];

export const isArrayQuantifier = (expr: Expr): expr is ArrayQuantifier =>
  expr.op === "some" || expr.op === "elemMatch" || expr.op === "arraySome";

/** A JSON value is a plain object element when it is non-null, non-array. */
export const isObjectElement = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Classify a JSON value if it is a scalar; objects and arrays return `undefined`. */
export const scalarKind = (value: unknown): ScalarKind | undefined => {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return "boolean";
    case "number":
      return "number";
    case "string":
      return "string";
    default:
      return undefined;
  }
};
