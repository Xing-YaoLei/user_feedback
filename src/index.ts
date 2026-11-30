/**
 * Public entry point for the content-routing event bus.
 *
 * Callers can evaluate expressions directly (`matchesExpr`), work with a raw
 * field-index container (`FieldIndices`), or use the full indexed router
 * (`SubscriptionRouter`) that maintains a shared compiled graph.
 */

export { matchesExpr, matchesPredicate, matchesArrayQuantifier } from "./interpreter.ts";
export {
  ARRAY_QUANTIFIER_OPS,
  isArrayQuantifier,
  isObjectElement,
  isPredicate,
  scalarKind,
} from "./types.ts";
export type {
  ArrayQuantifier,
  ArrayQuantifierOp,
  Expr,
  FieldPath,
  JsonObject,
  JsonPrimitive,
  JsonValue,
  Predicate,
  ScalarKind,
  Subscription,
} from "./types.ts";

export { FieldIndices } from "./index/field-indices.ts";
export type { IndexedAtom } from "./index/field-indices.ts";
export { ArrayIndex } from "./index/array-index.ts";
export type { ArrayGroupAtom } from "./index/array-index.ts";
export { EqualityIndex } from "./index/equality-index.ts";
export { RangeIndex } from "./index/range-index.ts";
export { PrefixIndex } from "./index/prefix-index.ts";
export { PresenceIndex } from "./index/presence-index.ts";

export { NodeGraph, NodeKind, RefDelta } from "./graph.ts";
export type { GraphNode } from "./graph.ts";
export { SubscriptionRouter } from "./router.ts";
export type { MatchStats } from "./router.ts";

export { MISSING, lookup, lookupPresent, resolveScalar, scalarEquals } from "./path.ts";
