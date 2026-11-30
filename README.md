# Query Cost Admission

A TypeScript module for Node.js that decides, **before a request reaches the
aggregation service**, whether a structured query's worst-case cost fits an
admitted budget. It returns either an admitted result with a fully reviewable
cost decomposition, or a structured rejection carrying the actual parameters
and fragment sources that drove the decision.

## What it guarantees

- **Upper-bound pricing.** Scalar cost is its base cost; an object costs its
  base plus its sub-selections; a list costs its base plus the length upper
  bound times its sub-selection cost.
- **Lengths are never guessed.** A list length comes from the bound argument,
  or from the declared default. If neither is available, the plan is rejected;
  an out-of-range value is rejected too.
- **Reuse is shared, not expanded.** Fragment bodies are planned once and
  shared. A small plan whose logical expansion is astronomically large —
  billions of selections from a handful of reused fragments — is priced
  exactly in polynomial time, and an over-limit plan is rejected immediately
  with the multiplier path that caused it.
- **Merging with meaning.** Under one object, selections with the same response
  key, field, and resolved arguments merge their sub-selections and are charged
  once. The same response key with a different meaning is rejected. Different
  aliases are different response keys and are charged separately.
- **Exact beyond `2^53`.** All arithmetic is exact `bigint`. Totals larger than
  `Number.MAX_SAFE_INTEGER` remain accurately comparable; the public surfaces
  also expose exact decimal strings (`*Exact`).
- **Per-service budgets alongside the total.** A field may declare its owning
  downstream `service`; a request may then cap each service's worst-case reads
  independently of the overall `maxCost`. Per-service costs are folded over
  the same merged execution DAG with the same list lengths and exact integer
  rules, so a shared fragment that merges with a direct hit counts once and
  reuse under distinct lists is weighted per occurrence. The service totals
  plus the unattributed total always re-derive the request-wide total.
- **Conditions bind first.** `include` / `skip` are evaluated after variables
  bind. A suppressed node contributes no cost, no argument error, and no
  fragment expansion.
- **Fragments fail fast.** Unknown fragments and fragment cycles are rejected
  at plan time, before any cost is computed.

## Quick start

Requires Node.js with built-in TypeScript support (Node ≥ 22.6; developed on
Node 26). No compiler or third-party dependency is needed.

```bash
npm test     # run the full assertion suite (node:test)
npm start    # run the demo admission in src/cli.ts
```

```ts
import { admit } from './src/index.ts';

const fields = {
  viewer: { baseCost: 1, type: { kind: 'object' } },
  name:   { baseCost: 2, type: { kind: 'scalar' } },
  friends: {
    baseCost: 1,
    type: {
      kind: 'list',
      of: { kind: 'object' },
      lengthArgument: 'first',
      defaultLength: 10,
      minLength: 0,
      maxLength: 100,
    },
  },
};

const result = admit({
  selection: {
    field: 'viewer',
    children: [
      { field: 'name' },
      { field: 'friends', arguments: { first: { $var: 'take' } }, children: [{ field: 'name' }] },
    ],
  },
  variables: { take: 4 },
  fields,
  maxCost: 50,
});
// viewer 1 + name 2 + (friends 1 + 4 × name 2) = 12  → admitted
```

## Input model

A `SelectionNode` is a structured selection tree. It may carry:

| Field       | Meaning                                                                 |
| ----------- | ----------------------------------------------------------------------- |
| `field`     | Service field name.                                                     |
| `alias`     | Response key; defaults to `field`. Distinct aliases are priced apart.   |
| `arguments` | Literals or `{ $var }` references, used for list lengths and identity.  |
| `include`   | `{ variable, equals }`; expand only when the binding equals the value.  |
| `skip`      | `{ variable, equals }`; suppress when the binding equals the value.     |
| `fragment`  | Name of a spread to inline. A spread carries no field/arguments/children. |
| `children`  | Nested selection set for object and object-list fields.                 |

An `AdmissionRequest` also supplies `fragments` (named selection sets),
`variables` (bound literal values), `fields` (the service field map with
`baseCost` and `type`), an optional `maxCost` (a `number` or `bigint`), and an
optional `serviceBudgets` map (service name to a `number` or `bigint` budget).
Callers that only supply `maxCost` use the original entry point unchanged.

`FieldDescription.type` is one of `scalar`, `object`, or `list`. A list declares
`of` (an object element type), `lengthArgument`, optional `defaultLength`, and
the inclusive `minLength` / `maxLength` range. An optional `service` string on
the field description names the downstream service that owns the field; fields
without one stay in the unattributed bucket and never count toward a service
budget.

## Result model

`admit` is total: anticipated failures never throw. It returns
`{ admitted: true, breakdown }` or `{ admitted: false, rejection, breakdown? }`.

- `breakdown.steps` — one step per distinct selection node, in pre-order. Each
  step records `kind`, `path`, `field`, `responseKey`, `baseCostExact`,
  `multiplierExact`, `childrenSubtotalExact`, `subtotalExact`, `factors`,
  `sourceFragments`, and the list `parameter` that drove it.
- Reconstruct any step yourself:
  - `root`: `Σ children`
  - `scalar`: `base`
  - `object`: `base + Σ children`
  - `list`: `base + multiplier × Σ children`
- `breakdown.parameters` — every list length that actually participated, with
  its argument name, variable (if any), value, and whether it came from the
  default.
- `breakdown.dominant` — the multiplier chain that drives the total.
- Rejections carry a `code` (`UNKNOWN_FRAGMENT`, `FRAGMENT_CYCLE`,
  `DUPLICATE_RESPONSE_KEY_CONFLICT`, `MISSING_LIST_LENGTH`,
  `LIST_LENGTH_OUT_OF_RANGE`, `INVALID_BUDGET`, `INVALID_SERVICE_BUDGET`,
  `COST_EXCEEDED`, `SERVICE_BUDGET_EXCEEDED`, …), plus the path, the offending
  parameters, and — for `COST_EXCEEDED` — the exact total, the budget, and the
  multiplier path with fragment provenance. A `SERVICE_BUDGET_EXCEEDED`
  rejection names the over-limit `service`, its exact worst-case cost and
  budget, and the single `serviceItem` (path, field, exact contribution) that
  contributed most to the overrun.
- `breakdown.serviceCosts` — per-service worst-case accounting. Each service
  entry lists its contributing selection items with `baseCostExact`,
  `occurrenceWeightExact`, and `contributionExact`, plus an exact `totalExact`.
  Fields without an owner appear under `serviceCosts.unattributed`. Each
  `CostStep` also carries `occurrences` (incoming DAG edges) and
  `occurrenceWeightExact` (worst-case reads across the expanded response tree).

### Auditing a decomposition

`auditBreakdown(breakdown)` independently re-derives every step subtotal and
the total from the decomposition alone, proving the numbers reconstruct
exactly. `auditServiceCosts(breakdown)` does the same for the per-service
accounting: it re-walks the step DAG to rebuild the occurrence weights, checks
every item's `base × weight` contribution and each service total, and verifies
that the service buckets plus the unattributed bucket re-derive the request
total.

```ts
import { admit, auditBreakdown, auditServiceCosts } from './src/index.ts';
const result = admit(request);
if (result.breakdown) {
  const audit = auditBreakdown(result.breakdown); // { ok, problems }
  const serviceAudit = auditServiceCosts(result.breakdown);
}
```

### Per-service budgets in practice

```ts
const result = admit({
  selection,
  fields,
  maxCost: 100,                                // overall gate, optional
  serviceBudgets: { profile: 50, media: 20 }, // per-service gates, optional
});
// When the total fits but media alone exceeds 20, the result is
// { admitted: false, rejection: {
//     code: 'SERVICE_BUDGET_EXCEEDED',
//     service: 'media', serviceCostExact: '30', serviceBudgetExact: '20',
//     serviceItem: { path: 'viewer.friends.avatar', field: 'avatar',
//                    occurrenceWeightExact: '4', contributionExact: '24' } } }
```

## Layout

| File                | Responsibility                                                        |
| ------------------- | --------------------------------------------------------------------- |
| `src/index.ts`      | `admit` entry point and structured error boundary.                     |
| `src/planner.ts`    | Fragment expansion (shared, cycle-checked), conditions, merging.       |
| `src/cost.ts`       | Exact cost fold over the shared DAG and `auditBreakdown`.              |
| `src/arguments.ts`  | Argument / list-length resolution and rejection evidence.              |
| `src/conditions.ts` | Condition evaluation and value narrowing.                              |
| `src/numeric.ts`    | `bigint` magnitudes, saturation, exact formatting, budget parsing.     |
| `src/types.ts`      | Public type surface.                                                   |
| `src/errors.ts`     | Internal structured error type.                                        |
| `src/cli.ts`        | Demo harness (`npm start`).                                            |

## Tests

`npm test` runs `node --test` over `test/*.test.ts` with real assertions. It
covers:

- `cost-rules` — scalar/object/list pricing, defaults, exact big totals.
- `merging` — same-object merging, aliases, response-key conflicts.
- `conditions` — `include`/`skip` after binding, including inside fragments.
- `fragments` — reuse accounting, unknown names, direct/indirect cycles.
- `rejections` — unknown fields, length gaps/ranges, budgets, provenance.
- `service-budgets` — field ownership, per-service worst-case accounting over
  the merged DAG, merge-once and weighted-reuse rules, exact reconciliation,
  the total-ok/one-service-over rejection, invalid budgets, interleaving, and
  oversized exact totals.
- `decomposition` — reconstruction, determinism, deep nesting, interleaving.
- `extreme-reuse` — 40-layer fan-out rejected instantly with its multiplier
  path; exact expansion counts far beyond `2^53`.

All data is local synthetic input; no external service is contacted and no
temporary files are written outside the workspace.
