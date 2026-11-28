# Dead-letter transfer state module

A durable, TypeScript-only state module for dead-letter routing on Node.js. It
answers one question for every routed copy of a message: **why was this branch
allowed to be re-delivered, or why was this candidate judged a cycle?** — using
the real queue path, not a compressed summary.

## Quick start

Requires Node.js ≥ 22.6 (built-in TypeScript type stripping; no compiler, no
dependencies).

```bash
npm test      # run the real assertion suites, including interleaving and crashes
npm start     # run a self-contained demo against a temporary workspace directory
```

The demo prints a full state catalog. Test data is always written under the
workspace (`.tmp-*` directories are removed after each test; `npm start` uses a
temporary `.dlq-demo-*` directory unless `--dir` is given).

## Usage

```ts
import { DeadLetterTransferService } from './src/index.ts';
import { InMemoryTargetAdapter } from './src/adapters/memory-target.ts';

const adapter = new InMemoryTargetAdapter();
const service = new DeadLetterTransferService({ directory: './state', adapter });
await service.init();

await service.registerBranch({ branchId: 'root', queue: 'orders', ttlMs: 30_000 });

const result = await service.transfer({
  operationId: 'op-2026-01-01-0001', // stable, caller-supplied
  branchId: 'root',
  queue: 'orders',
  reason: { kind: 'expired' },                       // or { kind: 'explicit-rejection' }
  targets: ['orders-retry', { queue: 'orders-dlq', expirationTtlMs: 60_000 }],
  byteBudget: 64 * 1024,
});

const catalog = await service.getCatalog(); // full state directory with evidence
```

## Semantics

### Per-branch state

Every branch record keeps three distinct things:

| Field | Meaning |
| --- | --- |
| `path` | Real queue path since the **last explicit rejection**, including the current queue. This is the only basis for cycle decisions. |
| `summary` | Compressed history: counts by queue + reason kind, most recent entry first. Explanatory only. |
| `ttlMs` | The expiry policy of the queue the branch currently sits in. |
| `reasonLog` | Full reason records, including the original TTL removed by an expiry. |

The compressed summary never replaces the real path. A catalog inspector can
read `realPath`, `lastDecision.checkedPath`, and `cyclesObserved[].realPath` on
each branch to reconstruct the route.

### Cycle rule

An **automatic expiry** prepares one candidate branch per target. A candidate is
discarded as a cycle only when its target already appears on the source's real
path since the last explicit rejection:

```
checkedPath = source.path            // e.g. [A, B, C]
target = A                           // A is on the path -> cycle
realPath = [A, B, C, A]; repeatedAt = 0
```

A discarded candidate creates **no branch**; its evidence is recorded on the
source (`cyclesObserved`) and in the catalog `decisions` with
`decisionBasis: "real-path"`. Other targets of the same operation are still
derived.

An **explicit rejection** opens a new path. The resulting path restarts at the
source queue, and re-entering a queue visited before the rejection is allowed.
The evidence records `reentryIntoVisitedQueue: true` for such a branch.

### Multi-target derivation

All targets of one operation derive from the same parent snapshot
independently. The same target queue is derived once (`branchId` is a
deterministic function of operation + source + target). Two branches with
identical summaries on different paths never share a cycle conclusion, because
the rule reads each branch's own real path.

### TTL on first expiry

On the first expiry the source's active TTL (used for automatic expiry) is
removed, and the original value is preserved in the `reasonRecord`. Targets use
their own `expirationTtlMs`; a target without one does **not** inherit the
source's removed TTL.

### Durability and idempotency

1. The whole derived plan is written durably (`journal/plan-<hash>.json`) before
   any target sees it.
2. The source is marked `draining` and its TTL is removed.
3. Each target adapter `accept`s by `derivationId`. The adapter must treat that
   id as its idempotency key.
4. Each confirmation is journaled individually.
5. The source is removed only after **every** non-cycle target is confirmed.
6. If every target was a cycle, nothing is re-delivered and the source stays
   `active` (it is never silently dropped).

Retrying the same `operationId`:

- identical content → the original plan is returned (`replayed: true`), with
  only unconfirmed derivations re-sent;
- different content → `conflict` (HTTP 409 shape), state untouched.

After a restart call `service.recover()`: it replays every journaled plan
(healing a crash between any two writes) and re-sends only the missing
confirmations. `service.resume(operationId)` does the same for one operation.

### Byte budget

`byteBudget` bounds the UTF-8 bytes of any single derived metadata payload. If
any one derived record exceeds it, the **entire** operation is rejected and the
source branch is left byte-for-byte unchanged (no journal entry, no operation
record, no target call).

## Module layout

```
src/types.ts                 public types (catalog, plans, evidence)
src/normalize.ts             request normalization, stable fingerprints, summary bumps
src/planner.ts               pure path/cycle/TTL derivation and evidence
src/service.ts               orchestration, durable journal, confirmations, recovery
src/storage.ts               atomic snapshot + per-operation journal files
src/adapters/memory-target.ts  caller-side idempotent target adapter (local verification)
src/cli.ts                   demo entry point
test/*.test.ts               node:test suites with real assertions
```

## Error codes

`DeadLetterError.code` is one of: `invalid-request`, `unknown-branch`,
`branch-removed`, `branch-draining`, `queue-mismatch`, `operation-conflict`,
`byte-budget-exceeded`, `corrupt-state`, `unsupported-state-version`,
`unknown-operation`.

## Local verification design

Tests use only local synthetic data and the in-memory target adapter. Crash
scenarios are driven by service failpoints (`crashAfterJournalWrite`,
`crashAfterAccepts`, `crashAfterConfirmations`) plus a fresh service instance
pointed at the same directory, which is exactly what a process restart does.
