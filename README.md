# Two-choice weighted mesh router

A dependency-free TypeScript module for Node.js that, on every routing
decision, samples **exactly two distinct endpoints** from the current weight
snapshot and picks the better one by a *decaying latency-peak × in-flight*
score. It is built around the parts of a real service mesh that are easy to
get wrong: abrupt weight changes, late-arriving samples, restarts that reuse
an endpoint id, and cancellations where the adapter takes time to actually
exit.

- **Weighted, two-choice sampling with no rescans.** Each request makes at
  most two integer draws (`O(log n)` each via a Fenwick tree over weights) and
  never enumerates the endpoint set. The second endpoint is sampled from a
  snapshot that excludes the first draw's weight, so it is always a *different*
  endpoint — no "redraw until different" loop.
- **Score.** `score = peak * (inflight + 1) / weight`, lower is better; ties
  break on the lower endpoint id. Occupancy (`inflight`) is charged only on a
  successful selection, so a slow instance already carrying many requests is
  avoided even if its weight is high.
- **Decaying latency peak.** `peak(t) = max(baseline, max_i latency_i *
  exp(-(t - completedAt_i) / tau))`, where `baseline > 0` and the maximum runs
  over **accepted successful samples only**. A failure ends occupancy and
  contributes no sample.
- **Late samples decay from completion.** A sample reported late is folded in
  at its real `completedAt`, so it contributes exactly what it would have if it
  had arrived on time — it never looks "fresh".
- **Generation-safe.** A selection issues an attempt token that belongs to the
  exact endpoint *instance* (`endpointId` + `generation` + internal
  `instanceSeq`). A report from a replaced or removed instance is rejected as
  `stale-instance` and can never update the newer instance that reused the id.
- **Cancellation defers occupancy return.** `cancel` only marks intent; the
  occupancy is returned when `settle` reports the adapter's real exit.
- **Replayable decisions.** Every `SelectionDecision` records both candidates'
  full `peak` state, scores, weights, inflight, the raw integer draws with their
  resolved positions, the winner and the token — enough to recompute the
  choice from the formulas alone.

## Requirements

- Node.js **>= 22.18** (runs the `.ts` sources directly via built-in type
  stripping; no build step, no `tsc`, no dependencies).

## Install & run

```sh
npm test        # full test suite (assertion failures exit non-zero)
npm run demo    # a narrated end-to-end scenario
```

All tests run against local synthetic data and an injected adapter/random
source; no external services are contacted and all state lives in memory in
this workspace.

## Quick start

```ts
import { TwoChoiceRouter, createSeededRandomSource } from "./src/index.ts";

const router = new TwoChoiceRouter({
  random: createSeededRandomSource(42), // or new CryptoRandomSource()
  decayConstant: 30_000,               // tau, in the same unit as `now`
  baselineLatency: 10,                 // positive peak floor
});

router.addEndpoint({ id: "node-a", weight: 2, generation: 1 }, 0);
router.addEndpoint({ id: "node-b", weight: 1, generation: 1 }, 0);

const decision = router.select(1_000);
// decision.candidates : the two drawn endpoints, their peaks and scores
// decision.draws      : the integer draws ({ value, bound, position })
// decision.selected   : the winner and the reason for winning
// decision.token      : the attempt token; record its ownership

// The adapter finished at t=1_010; the report arrives at t=1_050.
router.settle(
  decision.token,
  { status: "success", latency: 25, completedAt: 1_010 },
  1_050,
);
```

## API

### Construction

`new TwoChoiceRouter(options)`

| option            | meaning                                                        |
| ----------------- | -------------------------------------------------------------- |
| `random`          | `{ nextInt(bound): number }`, uniform integer in `[0, bound)`. |
| `decayConstant`   | `tau` of the latency-peak decay.                               |
| `baselineLatency` | default positive peak floor (default `1`).                     |

Provided random sources: `CryptoRandomSource` (uniform, `node:crypto`-backed),
`SeededRandomSource` / `createSeededRandomSource(seed)` (deterministic),
`ScriptedRandomSource` (explicit sequence). Any object with `nextInt(bound)` is
accepted.

### Endpoints

- `addEndpoint(spec, now)` — register; throws `duplicate-endpoint` if active.
- `upsertEndpoint(spec, now)` — register **or restart**: a new `generation`
  starts with a clean peak and no occupancy; pending attempts from the old
  instance stay accountable but are `stale-instance` when settled.
- `removeEndpoint(id)` — unregister; its pending attempts become stale.
- `setEndpointWeight(id, weight, now)` — change the snapshot weight; inflight
  is untouched.
- `getEndpoint(id, now)` / `inspect(now)` — operator views (`peak`, `score`).
- `hasEndpoint(id)`, `endpointCount`, `totalWeight`, `lastTime`,
  `selectionsIssued`.

`spec` = `{ id: string; weight: positive integer; generation: non-negative
integer; baselineLatency?: positive number }`.

### Selection

`select(now): SelectionDecision`

- One active endpoint → selected directly, **no draw** (`reason:
  "only-endpoint"`, `draws: []`).
- Otherwise draw 0 over `totalWeight`; draw 1 over `totalWeight -
  weight(first)` in a snapshot excluding the first endpoint. Both draws are
  single Fenwick descents; nothing scans the endpoint list.
- Issues the token and charges `inflight + 1` on the winner.

`SelectionDecision` fields: `selectionId`, `at`, `totalWeight`, `draws`,
`candidates`, `selectedIndex`, `selected`, `reason`, `token`, `inflightAfter`.
Each `CandidateScore` carries `endpointId`, `generation`, `instanceSeq`,
`weight`, `weightStart`, `inflight`, `peak` (`PeakDetail`), `score`,
`drawIndex`, `position`.

### Settling attempts

- `cancel(token)` — mark intent only; the attempt stays `cancelling` and keeps
  its occupancy until the adapter reports its exit.
- `settle(token, outcome, now)` — the sole point where occupancy returns.
  - `{ status: "success", latency, completedAt }` — records the sample decayed
    from `completedAt` (required, must be `<= now`).
  - `{ status: "failure" }` — releases occupancy, records no sample.
  - Stale registration → `reason: "stale-instance"`, `sampleRecorded: false`;
    the current instance is untouched.
  - `token` ownership is checked (`attemptId` plus every ownership field); a
    forged token is rejected as `invalid-token`.
- `getAttempt(attemptId)` / `pendingAttempts()` — inspect outstanding work.

### Errors

Failures throw `RouterError` with a stable `code`: `invalid-config`,
`invalid-endpoint-id`, `invalid-weight`, `weight-overflow`,
`invalid-generation`, `invalid-baseline`, `duplicate-endpoint`,
`endpoint-not-found`, `no-endpoints`, `invalid-time`, `invalid-latency`,
`invalid-completed-at`, `invalid-outcome`, `invalid-random-draw`,
`invalid-token`, `unknown-attempt`, `internal-invariant`.

## Formulas (for independent recomputation)

Given a candidate's frozen `PeakDetail { baseline, sampleMax, checkpointAt,
decayConstant }` and the decision time `t`:

```
peak(t)  = max(baseline, sampleMax * exp(-(t - checkpointAt) / decayConstant))
score    = peak(t) * (inflight + 1) / weight
winner   = lower score, then lower endpointId
```

`sampleMax` is the maximum, over accepted samples, of `latency_i *
exp(-(checkpointAt - completedAt_i) / tau)`; because every sample decays by
the same factor this single scalar reproduces
`max_i latency_i * exp(-(t - completedAt_i) / tau)` exactly, for any `t` —
including samples reported long after they completed. The exported helpers
`peakAt`, `scoreOf`, and `compareScoreThenId` implement these formulas
directly.

### Draw replay

For a decision with two candidates:

```
draw 0: value in [0, totalWeight)
        position0 = value0
        candidate0 owns position0 (weightStart0 <= position0 < weightStart0 + weight0)

draw 1: value in [0, totalWeight - weight0)
        position1 = value1 < weightStart0 ? value1 : value1 + weight0
        candidate1 owns position1, and position1 is never inside candidate0's range
```

This is why the two candidates are guaranteed distinct without retrying.

## Correctness properties exercised by `npm test`

- weighted first draw follows declared weights; both draws are `O(log n)`;
  every first draw can pair with every other endpoint; the second draw's bound
  is exactly `totalWeight - weight(first)`.
- all-candidates score/peak values replay from their own recorded state under
  900-step interleavings (weight shocks, endpoint churn, late samples,
  cancellations, stale reports) across several seeds.
- peak equals the explicit `max(baseline, max_i ...)` formula after each
  accepted sample.
- late samples match an identically-timed on-time sample.
- failures release occupancy but never change the sample maximum.
- a busy slow instance loses to an idle fast one; decay restores a slow
  endpoint over time.
- cancellation keeps occupancy until the adapter's real exit.
- replacements and removals make old reports `stale-instance`; the new
  instance is never updated.
- randomized add/remove/reweight/upsert churn keeps `totalWeight` equal to a
  reference sum across thousands of operations.
- 5,000-endpoint selection stays correct.

## Layout

```
src/
  index.ts      public exports
  router.ts     TwoChoiceRouter
  types.ts      public types (decisions, tokens, peaks, views)
  formulas.ts   peakAt / scoreOf / compareScoreThenId
  fenwick.ts    WeightIndex (O(log n) weighted sampling)
  random.ts     RandomSource interface + Crypto/Seeded/Scripted sources
  validate.ts   input validation
  errors.ts     RouterError
  demo.ts       narrated scenario (npm run demo)
test/
  *.test.ts     node:test suites
  audit.ts      independent replay helpers
  helpers.ts    scripted random sources
```

All state is in memory and per-process; no temporary files are written.
