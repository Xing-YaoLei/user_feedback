# Renewal Batching (Node.js / TypeScript)

Deterministic, generation-safe batching of session renewals on Node.js.

Sessions are grouped by target service. Each session has a generation and an
inclusive `[open, close]` send window. A plan must use the fewest possible
adapter calls for the currently unsent fixed set, may send several batches at the
same tick, and must never expand the plan tick by tick. The clock is injected by
the caller.

## Quick start

```bash
npm test          # real assertions + interleaving/crash scenarios
npm run example   # worked example: A=[1,4], B=[3,6], cap=2
```

Node >= 22.6 runs the TypeScript sources directly (type stripping), so there is
no build step and no compiler dependency.

## Layout

```
src/planner.ts    pure planning: missed windows first, then fewest-call batches
src/executor.ts   execution: generation checks, per-member settlement, resends
src/adapter.ts    FakeAdapter: idempotency, fault injection, local live state
src/index.ts      public module entry (export all of the above)
examples/         runnable worked example
test/             node:test suites
```

## Planning model

1. **Missed first.** Any session whose window closed before the preview tick is
   reported in `preview.missed` and never scheduled. Revoked (`cancelled`)
   sessions are reported too.
2. **Fewest calls, no tick expansion.** For each service the planner repeatedly:
   - takes the earliest-closing pending session as the *driver*;
   - fixes the batch's common send tick at the driver's `close` (the latest tick
     that still covers it, which maximizes co-batching);
   - fills at that tick with already-sendable sessions, earliest deadline first,
     equal deadlines by id, up to `cap`;
   - repeats.
   Candidate ticks are only session deadlines, so a window `[5, 10^9]` costs the
   same as `[5, 6]`. `test/optimality.test.ts` fuzzes the greedy against an
   exhaustive minimum-cover search (300 randomized cases).
3. **Auditable batches.** Each batch reports its `at`, the intersection
   `window = [max open, min close]`, the members, and a `basis` string with the
   driver, eligibility count and fill ratio.

Example: A=`[1,4]`, B=`[3,6]`, cap 2. The intersection is `[3,4]`; both go in
one call at tick 4. A is not sent at tick 1 just because it was queued first.

## Execution model

- **Only unsent batches are re-planned.** Once a batch is sent, its members and
  operation id are frozen. New sessions, revocations and the new windows from
  successful receipts feed the *next* plan only.
- **Re-check before sending.** At execute time the actual tick and each member's
  generation/revocation/window are re-checked. Invalid members are dropped from
  the request (`invalid-member` settlements); if the batch is past its last tick
  it fails explicitly (`expired`).
- **Per-member settlement.** A reply is settled member by member: one member's
  revocation does not cancel a sibling's success, and an older-generation receipt
  is `stale-ignored` rather than allowed to revive a newer session.
- **Idempotent resends.** Operation ids are deterministic from
  `(service, sorted members+generations, plannedAt)`. A resend reuses the id; the
  executor first `query`s the adapter for an already-applied reply, then sends.
  `batcher.query(opId)` distinguishes `initial-plan` from `fault-resend`.
- **Same-tick multi-send.** Batches whose common send tick is the same go out in
  the same `execute`; each is counted individually.
- **Explicit failure.** Deferred batches are reported, not silently dropped;
  past-last-tick batches are returned in `failed` with `state: "expired"` and a
  reason.

## Public API

```ts
import { RenewalBatcher, FakeAdapter } from "./src/index.ts";

const adapter = new FakeAdapter(clock);          // or your own RenewalAdapter
const batcher = new RenewalBatcher({ adapter, clock, cap: 3 });

batcher.addSession({ id, service, generation, open, close });
batcher.revoke(id, generation);
batcher.preview();   // { missed, batches, calls }
batcher.plan();      // freezes the preview into batch records (stable op ids)
await batcher.execute();                          // sends the frozen plan
batcher.advanceRenewedToNextWindow();             // roll successful receipts forward
batcher.audit();                                  // every batch record
batcher.summary();                                // one line per batch, send ticks included
batcher.query(opId);                              // initial-plan vs fault-resend
```

`RenewalAdapter` is the only integration point: implement `send` (idempotent per
operation id) and `query`. The bundled `FakeAdapter` provides local live state,
per-id reply storage, fault injection (`failBeforeApply`, `loseReplyAfterApply`)
and call bookkeeping, so tests need no external service.

All temporary state lives in-process; tests do not touch the network or the
filesystem.

## Files at a glance

| Path | Role |
| --- | --- |
| `src/planner.ts` | interval-stabbing planner, `previewServiceGroups`, `workedExampleIntersection` |
| `src/executor.ts` | `RenewalBatcher`, frozen batches, generation recheck, settlement, `query` |
| `src/adapter.ts` | `FakeAdapter` with per-id idempotency and fault injection |
| `test/planner.test.ts` | worked example and ordering rules |
| `test/optimality.test.ts` | exhaustive cross-check of the minimum call count |
| `test/executor.test.ts` | crash, resend, stale-generation and revocation scenarios |
| `test/lifecycle.test.ts` | next-window roll-forward, expiry, query classification |
| `test/interleaving.test.ts` | same-tick faults, idempotency, arrivals between ticks |
| `test/grouped-input.test.ts` | per-service grouped input |
| `test/scale.test.ts` | 200k sessions plan without tick expansion |

## Node version note

The sources use erasable TypeScript only (no enums, namespaces or parameter
properties), so `node --test test/*.test.ts` works without `tsc` or any loader
on Node >= 22.6. `package.json` pins `engines.node >= 22.6`; this workspace runs
Node 26.8.1.
