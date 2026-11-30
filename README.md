# Quota coordinator with leased edge admission

A TypeScript implementation, running on Node.js, of a fixed-window quota
coordinator plus a node-side admission module. It combines three ideas:

- **two budget dimensions** — every fixed window limits both a global budget and
  a per-tenant budget, and a successful borrow reserves both atomically;
- **leases at the edge** — nodes borrow a bounded, expiring slice of quota and
  then admit requests locally, one by one, with no coordinator round trip;
- **unreliable messaging and clocks** — messages can be duplicated, reordered,
  delayed, or lost, nodes can restart into a new generation, and every clock may
  be off from the coordinator by a caller-declared bound.

Everything runs with Node's built-in test runner and native TypeScript support;
there is no build step and no third-party dependency.

## Quick start

```bash
npm test          # all assertions, including the transfer scenario
npm run demo      # the reproducible transfer scenario, human-readable
npm run demo:partial   # partial returns: return 4 of 10, keep spending 3
```

Requires Node **≥ 22.6** (type stripping). Verified on Node 26.8.

## Module entry points

`src/index.ts` re-exports the public surface. The important modules:

| File | Responsibility |
| --- | --- |
| `src/protocol.ts` | Wire messages, ids, and validation helpers |
| `src/clock.ts` | Clock abstraction, skew interval arithmetic |
| `src/coordinator.ts` | Budget accounting, leases, idempotent decisions, audit records |
| `src/node.ts` | Local admission, freezing returns, generations, durable intents |
| `src/client.ts` | `DirectClient` (in-process) and `SimulatedClient` (transport) |
| `src/network.ts` | Deterministic delivery simulator (drop/dup/delay/partition) |
| `src/sim.ts` | End-to-end harness, budget report, limit checker |
| `src/scenario.ts` | The reproducible quota-transfer scenario |
| `src/audit.ts` | Post-hoc reconciliation of admissions vs. coordinator records |

## Using it

### Coordinator

```ts
import { Coordinator, ManualClock } from './src/index.ts';

const clock = new ManualClock(0);
const coordinator = new Coordinator({
  clock,
  windowMs: 1000,          // fixed windows
  skewMs: 10,              // caller-declared clock skew bound
  globalLimitPerWindow: 100,
  tenantLimitsPerWindow: { A: 60, B: 60 },
  leaseTtlMs: 400,         // optional; defaults to windowMs / 2
});
```

`coordinator.handle(message)` accepts `borrow.request`, `return.intent`, and
`consume.report`, and returns the reply. Decisions are recorded permanently:
`coordinator.records()` returns the auditable log of borrows, rejections,
consumption, and returns; `recordsOfKind('borrow_granted')` etc. filter it.

### Node

```ts
import { QuotaNode, DirectClient } from './src/index.ts';

const node = new QuotaNode({
  nodeId: 'alpha',
  clock,                   // may be offset from the coordinator's clock
  skewMs: 10,
  borrowAmount: 40,
  tenantId: 'A',
});
const client = new DirectClient(coordinator);

await node.borrow(client, 'req-1', 10);       // I/O
node.tryAdmit(3);                             // synchronous, no I/O; 7 left
const partial = node.prepareReturn('ret-1', { amount: 4 }); // freeze 4, keep 3
await node.submitReturn(client, partial);     // credited 4, retryable/idempotent
node.tryAdmit(3);                             // still spendable
const rest = node.prepareReturn('ret-2');     // no amount: whole remainder
await node.submitReturn(client, rest);
node.reboot();                                // new generation
```

`tryAdmit` never touches the network, so local admission continues through
coordinator outages. `prepareReturn` deducts the offered amount from the local
spendable balance in the same synchronous step, so an offered unit becomes
inadmissible immediately and a unit can be either consumed or returned, never
both.

### Partial returns

A node may hand back any positive slice of its still-spendable lease, not just
the whole remainder. Borrowing 10 and admitting 3 leaves 7 spendable; the node
can return 4 and keep admitting from the other 3:

```ts
node.prepareReturn('ret-1', { amount: 4 });  // or preparePartialReturn('ret-1', 4)
await node.returnAmount(client, 'ret-2', 4); // prepare + send in one call
```

Calling `prepareReturn(id)` with no `amount` keeps the original behaviour: it
offers the whole spendable remainder and closes the lease to further admission
(`isFrozen()` becomes true). A partial return leaves the lease open
(`isFrozen()` stays false) and `localRemaining()` reports the untouched slice.

Every intent is still built at a synchronous stop boundary and persisted
before it is sent, naming the lease generation that holds the lease. The
coordinator credits each accepted intent exactly once, to both the global and
the owning tenant budget, and its per-return-id idempotence makes duplicated
deliveries and replays after a reboot harmless. `node.accountingOf(leaseId)`
and `node.leaseAccounting()` reconcile granted vs. consumed vs. offered vs.
spendable, for both a live lease and a generation abandoned by `reboot()`.

### Simulated network

```ts
import { Simulation, uniformPolicy } from './src/index.ts';

const sim = new Simulation({
  windowMs: 1000, skewMs: 10,
  globalLimitPerWindow: 100,
  tenantLimitsPerWindow: { A: 60 },
  policy: uniformPolicy({ minLatencyMs: 1, maxLatencyMs: 25, dropRate: 0.1, duplicateRate: 0.2, seed: 7 }),
});
const alpha = sim.addNode({ nodeId: 'alpha', tenantId: 'A', borrowAmount: 40, clockOffsetMs: -5 });
const tracked = sim.track(alpha.node.borrow(alpha.client, 'r1', 40));
await sim.settle(tracked);       // advances simulated time until the reply lands
```

`sim.budgetReport()` aggregates *real admission ledgers* per window and tenant;
`checkBudget(report, limits)` returns a list of violations (empty means all good).

Transport-level recovery is built in: `network.heal(nodeId)` invokes the
endpoint's `onReconnect()`, which re-sends every request still awaiting a reply
using its original id. Satisfiable borrows therefore resume without the caller
retrying by hand.

## Design notes

### Conservative skew handling

A node reading `r` is only consistent with true time in `[r - skew, r + skew]`.
An admission therefore requires the *whole* interval to fit inside both the
window and the lease:

```
r - skew >= windowStart
r + skew <= expiresAt        (coordinator always grants expiresAt <= windowEnd - skew)
```

This bounds the real admission strictly inside the fixed window even for the
worst permitted clock offset. The coordinator additionally refuses any grant
that would leave less than `> 2*skew` of usable life before the window ends, and
its constructor rejects `windowMs <= 4*skew + 2`, so a safely-usable reading
always exists.

### Budget accounting model

Three per-window figures, per dimension (global and each tenant):

- **committed** (`globalReserved`) — every granted amount not yet credited back.
  This is what `limit - committed` gates new grants. Confirmed consumption stays
  in it: used quota is spent, not returned.
- **consumed** (`globalConsumed`) — the part of committed quota already
  confirmed by consumption reports.
- **outstanding** — `committed - consumed`: granted but neither consumed nor
  returned. This is the slice a live lease can still spend or hand back.

Only an accepted return lowers `committed`. A dead node's unconfirmed remainder
therefore keeps occupying its window, and an old-window lease simply vanishes
with its window rather than carrying over.

### Window and lease semantics

- Budgets are per fixed window; nothing carries forward. Quota from an earlier
  window that arrives late is **refused** (`stale_window`) and never credits the
  current window.
- An unconfirmed lease remainder keeps occupying its window until the window
  ends. Once the window ends it simply ceases to exist.
- A node may return only the part of a lease it did not consume. The return
  intent states the stop boundary (`frozenFromSeq`) and the amount consumed up to
  that boundary; the coordinator accepts only when
  `consumedAtBoundary + amount + previouslyCreditedReturns <= lease.amount`
  (equality for a whole-remainder return). This makes each unit at most one of
  consumed or returned.

### Returns, partial or full

A return may hand back any positive slice of the lease's still-spendable
balance, or the whole remainder. In every case the coordinator checks

```
consumedAtBoundary + amount + previouslyCreditedReturns <= lease.amount
```

so each unit is at most one of consumed or returned. A whole-remainder return
closes the lease and the sum is exact; a partial return leaves the rest of the
lease free to keep admitting. The declared stop boundary must not contradict
consumption already reported at or before that ledger position; against earlier
returns the coordinator checks the highest boundary declared so far, so
legitimate out-of-order delivery of several partial returns is accepted while a
node still cannot re-open units it has already acknowledged as spent. Only the
accepted return's own amount is credited, back to both the global budget and the
owning tenant budget, once per return id.

### Idempotence and generations

- Every borrow/return carries a caller id. Replaying an id returns the original
  decision with `duplicate: true` and has no accounting effect. Borrow idempotence
  is scoped to `(node, generation, requestId)`, so a restarted node can reuse an
  id without colliding with its dead generation's decision.
- Consumption reports are keyed by `(nodeId, generation, seq)`, so duplicated
  reports are de-duplicated while a new generation's ledger cannot collide with
  an old one.
- A node restart increments the generation and abandons the in-memory lease. A
  borrow from a retired generation is refused (`stale_generation`) and cannot
  reserve fresh budget.
- A durable return intent (id + lease id + generation + boundary) survives a
  restart; replaying it after recovery is a trustworthy final account and is
  accepted, while a *successor generation* claiming the old lease's remainder
  under its own generation is refused (`generation_mismatch`).

### Auditable records

The coordinator logs every decision with its inputs and resulting counters
(`globalReservedAfter`, `tenantReservedAfter`, `leaseOutstandingAfter`, …). The
`Simulation`/`scenario` helpers reconstruct per-window, per-tenant consumption
from the nodes' local ledgers and compare it with the coordinator's accounting;
`auditConsumption` only reports the coordinator as over-counting, never under.

## The reproducible demo

`npm run demo` runs one fixed schedule with deterministic delivery and prints:

1. the timed schedule (partition, freeze, reboot, retry, duplicate return,
   second outage, window switch),
2. the coordinator's decision log,
3. every real local admission,
4. the per-window/per-tenant budget check computed from those admissions,
5. the key facts the tests assert.

It exercises: a node losing its link mid-window, freezing and preparing a return
while partitioned, rebooting into a new generation, its queued borrow and
durable return resuming automatically when the link heals, a duplicated grant
that must not reset local quota, a duplicated return that must credit once, the
same units re-offered under a new id (refused), a dead node's unconfirmed
remainder that keeps occupying only its own window, and a window switch where an
old-window return and a retired-generation borrow are both refused.

## Tests

`npm test` runs everything with the Node built-in runner and exits non-zero on
failure. The suites are:

- `test/clock.test.ts` — skew interval arithmetic, adversarial ±skew clock
  offsets swept across a whole lease, coordinator grant margins.
- `test/coordinator.test.ts` — budget dimensions, local admission during
  outages, boundary/expiry semantics, return accounting, fencing, generations,
  idempotence, records.
- `test/network.test.ts` — dropped/duplicated/out-of-order delivery, partition
  and recovery (including automatic retry on heal), the full scenario, budget
  invariants from real admissions.
- `test/audit.test.ts` — reconciliation of real admissions with coordinator
  accounting, including a deliberately inconsistent case.
- `test/fuzz.test.ts` and `test/extended-fuzz.test.ts` — seeded random schedules
  (borrow/admit/return/reboot/partition) under lossy duplicated delivery,
  checking every window stays inside budget, every lease is fully accounted, and
  committed quota never exceeds its window/tenant limit.
- `test/partial-return.test.ts` — partial returns: borrow 10 / spend 3 / return
  4 / keep spending 3, whole-remainder compatibility, multiple partial returns,
  re-offer refusal, a delayed duplicated partial return surviving a reboot
  (credit once, exactly the offered amount), and a confirmation arriving after a
  reboot still matching the durable intent.
- `test/partial-return-fuzz.test.ts` — seeded schedules mixing partial returns,
  full returns, reboots, and partitions over a lossy/duplicating network,
  checking no budget overspend, no double credit, and non-negative lease
  residue.

All temporary data stays inside this workspace; no external service is used.
