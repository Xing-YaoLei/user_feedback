# user_feedback — content-routing event bus

Dependency-free TypeScript modules that evaluate subscription expressions over
JSON-like events, either directly (`matchesExpr`) or through path-scoped
indices (`FieldIndices`, `SubscriptionRouter`). Runs directly on Node's built-in
TypeScript type stripping — no build step, no compiler.

## Requirements

- Node.js >= 22 (developed and verified on Node v26.8.1, npm 11.19.0).
  TypeScript files are executed via strip-only type support.

## Run the tests

```sh
npm test
```

This runs `node --test test/` and exercises real assertions, including the
required array-quantifier scenario, interpreter/index parity, interleaved
add/remove operations, and randomized parity checks. A failing assertion exits
non-zero.

## Baseline compatibility check

The archived baseline command still passes unchanged:

```sh
node --input-type=module -e 'import assert from "node:assert/strict"; import { matchesExpr } from "./src/interpreter.ts"; import { FieldIndices } from "./src/index/field-indices.ts"; assert.equal(matchesExpr({ op: "eq", path: ["region"], value: "east" }, { region: "east" }), true); const indices = new FieldIndices(); indices.add(1, { op: "eq", value: "east" }); assert.equal(indices.remove(1), true); assert.equal(indices.atomCount, 0)'
```

## Expressions

Existing scalar predicates are unchanged:

```ts
{ op: "exists", path: ["region"] }
{ op: "eq",     path: ["region"], value: "east" }
{ op: "range",  path: ["qty"],    min: 5, max: null }
{ op: "prefix", path: ["sku"],    prefix: "A" }
```

Boolean composition is unchanged: `not`, `and`, `or`, `const`.

### Array quantifiers

A new quantifier matches **one array element** against a group of
element-relative subconditions:

```ts
{
  op: "some",              // alias: "elemMatch" | "arraySome"
  path: ["items"],         // absolute path to the array
  children: [
    { op: "eq",    path: ["sku"], value: "A" },
    { op: "range", path: ["qty"], min: 5, max: null },
  ],
}
```

Semantics, identical in the interpreter and the indexed router:

- Every subcondition path is relative to a single object element. All
  subconditions in one group are evaluated against the **same** element, so
  `{sku:"A",qty:1}` and `{sku:"B",qty:8}` never jointly satisfy the group.
- A missing path, a non-array value, an empty array, or an array of only
  non-object elements yields `false`.
- Non-object elements are skipped, not treated as errors.
- Groups nest: a subcondition may itself be an array quantifier, resolved
  against the enclosing element.
- An empty `children` list is vacuously satisfied by every object element,
  mirroring empty-`and` semantics; it is true iff at least one object exists.
- Quantifiers compose with `and`/`or`/`not` like any other condition.

## Modules

| Module | Purpose |
| --- | --- |
| `src/index.ts` | Public entry point, re-exporting everything below. |
| `src/interpreter.ts` | `matchesExpr` / `matchesPredicate` / `matchesArrayQuantifier` — reference semantics. |
| `src/index/field-indices.ts` | `FieldIndices`: per-path scalar + array indices with exact add/remove. |
| `src/index/array-index.ts` | `ArrayIndex`: array-quantifier groups keyed by array path. |
| `src/graph.ts` | `NodeGraph`: interned, reference-counted expression graph. |
| `src/router.ts` | `SubscriptionRouter`: compiled subscriptions, index-assisted matching. |

## Router

```ts
import { SubscriptionRouter } from "./src/index.ts";

const router = new SubscriptionRouter();
router.add("a5", {
  op: "some",
  path: ["items"],
  children: [
    { op: "eq", path: ["sku"], value: "A" },
    { op: "range", path: ["qty"], min: 5, max: null },
  ],
});

router.match({ items: [{ sku: "A", qty: 1 }, { sku: "B", qty: 8 }] }); // []
router.match({ items: [{ sku: "A", qty: 5 }] });                       // ["a5"]
router.remove("a5");
```

Indices are consulted only for paths present in the event, then each candidate
is **verified** against the same predicate/quantifier code the interpreter
uses. Indexed results are therefore always identical to `matchesExpr`.

Expressions are compiled into a structurally shared graph. Removing one
subscription decrements reference counts; a shared array condition used by
other subscriptions stays interned and indexed until the last sharer is
removed.
