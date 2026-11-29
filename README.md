# Rendezvous Rule Kernel

A single-process Node.js kernel that decides when messages from one or more
channels form a **composition** for a **rule**, reserves that composition
atomically, and hands it to an asynchronous dispatch adapter.

It exists to make one guarantee easy to state and hard to break:

> A message is consumed by at most one composition, and a composition is
> either fully reserved and dispatched or not reserved at all. Revocation and
> dispatch start may race; neither outcome loses a message or consumes one
> twice.

## Requirements

- Node.js **≥ 22.6** (this project was built and verified on Node.js 26.8.1).
  TypeScript is executed directly by Node's built-in type stripping; there is
  no build step and no compiler dependency.
- No third-party packages.

## Quick start

```bash
npm test     # runs the full node:test suite with real assertions
npm run demo # runs a scripted end-to-end example
```

Everything is plain ESM TypeScript. A minimal program:

```ts
import { createKernel } from "./src/index.ts";

const kernel = createKernel({
  limits: { maxMessages: 1_000, maxCompositions: 32 },
  adapter: async ({ composition }) => {
    // Ship the group; returning a rejected promise is reported as a failure.
    console.log(composition.id, composition.members.map((m) => m.message.id));
  },
});

kernel.registerRule({ id: "ship", requirements: { payment: 1, warehouse: 2 } });
kernel.addMessages([
  { id: "pay-1", correlationKey: "order-7", channel: "payment" },
  { id: "w-1", correlationKey: "order-7", channel: "warehouse" },
  { id: "w-2", correlationKey: "order-7", channel: "warehouse" },
]);

await kernel.whenIdle(); // resolves when no dispatch is reserved or running
```

## Concepts

| Term | Meaning |
| --- | --- |
| **Channel** | A named message stream, e.g. `payment` or `warehouse`. |
| **Correlation key** | Messages only rendezvous inside one key. |
| **Registration seq** | Globally monotonic, never reused. Assigned to messages *and* rule revisions. Ordering source of truth. |
| **Rule** | `{ id, requirements: { channel: count }, accept? }`. Counts are positive integers. |
| **Rule revision** | Re-registering the same `id` creates revision *n+1*; the previous revision is retired. |
| **Composition** | The concrete messages a rule revision claimed. Members are emitted in channel-sorted, then seq order. |
| **Dispatch** | Handing a composition to the adapter. Split into two commits: **reserved** and **started**. |

### Selection

Each pass, for every (correlation key, active rule) pair that has enough
unoccupied messages, a candidate is built from **the earliest eligible message
of each channel** (earliest = smallest registration seq; `accept` may filter).
Candidates are ordered by:

1. **max member seq** (ascending) — an older group never waits behind a newer
   one, even when two rules want the same earliest message;
2. **rule id** (lexicographic);
3. **member id list** (lexicographic, canonical order).

The smallest candidate is reserved. Selection and reservation happen in one
synchronous turn, so two rules can never each take half of the same message
set. The winner's `rivals` list is kept in the trace so the tie-break can be
recomputed from the record alone.

### Reservation, return, and start

```
select  ->  reserve (all members, atomically)  ->  [start barrier]  ->  start  ->  adapter
                     |                                    |
                     +---- rule revoked here -------------+--> return whole group
```

- The composition is marked `reserved` and every member moves from *queued* to
  *reserved* synchronously. Nothing is half-reserved.
- Dispatch start is queued on the microtask queue (or behind the optional
  `beforeStart` hook).
- If the rule is revoked or replaced **before** start, the whole group is
  returned at each member's **original registration position** — a message
  registered in the meantime can never overtake a restored one.
- Once start commits, the messages are spent: revocation lets the work drain,
  and a failure is reported with the original composition and **never retried**.
  A failure frees the message slots but never re-queues the messages.

### Revocation and replacement

`revokeRule(ruleId, expectedRevision?)` retires the active revision. Passing the
revision you believe is active makes stale handles safe: a message from an old
revision cannot revoke a newer one. `registerRule` with an existing id performs
a replacement, which is the same retirement followed by a new revision.

A composition carries the **revision** it was reserved under. Terminal dispatch
outcomes only touch that composition's own record, so an old revision's reply
can never undo, return, or fail a composition belonging to a new revision.

### Limits

`limits.maxMessages` and `limits.maxCompositions` are global caps.

- **Message slots** count every registered, unconsumed message: queued,
  reserved, and executing.
- **Composition slots** count reserved and started dispatches. A slot is freed
  only when the dispatch exits: fulfilled, failed, or returned.
- Going over a cap **rejects** the work (`LimitExceededError` on registration,
  a `composition-limit` reserve record when selecting) rather than queueing it.
  A blocked head-of-line candidate is not overtaken: nothing newer jumps ahead
  while the cap holds.

### Notifications and commit order

`notify(event)` is synchronous. It runs **after** the corresponding state
commit, and events are delivered in commit order. A notification may register
messages or rules; those registrations are queued behind the current events
and their own notifications fire afterwards, without re-entering the
dispatcher. Listener errors are collected in `kernel.notificationErrors` and
never corrupt state.

Notable events: `message-registered(s)`, `rule-registered`, `rule-replaced`,
`rule-revoked`, `candidate-formed`, `composition-reserved`, `reserve-skipped`,
`composition-returned`, `composition-started`, `composition-fulfilled`,
`composition-failed`, `message-consumed`, `limit-exceeded`.

### Evidence: the decision trace

Every committed decision appends a trace record:

- `selection` — per-channel `considered` ids, `filteredOut` ids, `chosen` ids,
  rule id/revision/seq, correlation key, the candidate `orderKey`, and `rivals`;
- `reserve` — either `reserved` (composition id, member ids, member seqs,
  order key) or `skipped` (reason `composition-limit`, usage, allowed);
- `return` — reason, every member's restored seq and queue position, `complete: true`;
- `started` / `fulfilled` — rule id and revision;
- `failure` — the full original composition, member ids and seqs, `retried: false`.

`traceEntries()` returns the retained window; `takeTrace()` drains it.
`traceRetention` bounds memory and `snapshot().traceDropped` counts evictions.

### Observability

- `usage()` — totals split into queued / reserved / executing messages and
  reserved / started compositions, plus per-key breakdown and detail rows.
- `snapshot()` — rules, outstanding messages, every composition ever reserved,
  usage, and trace.
- `invariantViolations()` / `assertInvariants()` — structural self-check: every
  message is in exactly one place, queues stay in registration order, no
  message is claimed by two live compositions, every reserved composition is
  scheduled to start.

## Crash safety

Pass a synchronous `journal(entry)` sink to get one plain-data record per
committed transition, appended **before** the matching notification. The
`JournalEntry` union is JSON-serializable.

`recoverKernel(journal, options)` replays a journal into a fresh kernel:

| Last state of a composition | Recovery action |
| --- | --- |
| `returned` | messages re-queued; nothing dispatched |
| `reserved`, no `started` | messages re-queued; nothing dispatched (reported in `interruptedReservations`) |
| `started`, no terminal entry | messages **withheld**; reported in `unresolved` with `retried: false` |
| `fulfilled` / `failed` | messages stay consumed |

Rule journals replay only the revision that was active at crash time. The
`recoverKernel` report notes both the new kernel's revision numbering and the
`journalRevision` the crashed process had reached.

`test/crash.test.ts` exercises this with real child processes that hard-exit at
each point (`process.exit(17)`), then recover from the on-disk journal.

## Layout

```
src/types.ts        public types (messages, rules, compositions, events, journal)
src/order.ts        seq-ordered insertion and candidate comparison
src/errors.ts       typed error classes
src/kernel.ts       the kernel: selection, reservation, dispatch, limits, trace
src/journal.ts      journal sink, recoverKernel, MemoryJournal
src/index.ts        public entry point
test/*.test.ts      real-assertion suites (selection, composition, revocation,
                    limits/notifications, journal, crash, interleaving)
examples/basic.ts   runnable demo
```

## Test suite

`npm test` runs `node --test test/*.test.ts`. It covers, among other things:

- all-or-nothing reservation across channels and competing rules;
- the full candidate ordering, including rival records;
- revocation before start (whole-group return at original positions) versus
  after start (drain, no return);
- rule replacement: new revision, old revision's replies cannot affect it;
- stale revocation handles;
- composition and message caps counting queued, reserved and executing work;
- commit-before-notify, notification-triggered registration, listener errors;
- crash recovery from real child processes, before and after start;
- a deterministic interleaving sweep over 60 randomized schedules that asserts
  no message is ever consumed twice or returned-then-consumed.
