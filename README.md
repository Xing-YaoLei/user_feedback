# Turn-based Reentrant Actor Runtime (Node.js / TypeScript)

A small, dependency-free Actor runtime for Node.js built around **explicit turn
boundaries**, **same-chain reentrancy**, **serial per-actor state access**,
**cancellation propagation**, **actor generations** and **one-shot durable
reminders**.

It answers one specific concurrency problem:

> One logical actor mutates its own state serially, but when actor A calls
> actor B, B may call back into A along the *same* call chain. Meanwhile other
> call chains must keep queueing, and observers must never see a half-finished
> turn.

Timers are logical, not wall-clock threads: a reminder belongs to an actor,
survives unload, settles at most once, and its consumption marker is atomic
with the business state it drives.

The runtime owns scheduling and invariants; persistence and transport are
**injected by the caller**, so there are no sockets, databases or timers baked
in. All tests use local synthetic data and adapters.

## Running

Requires Node.js ≥ 22.6 (uses the built-in TypeScript type-stripping — no
compiler or `node_modules` install needed).

```bash
npm test                      # all suites (baseline + reminders), non-zero exit on failure
npm run test:baseline         # node --test test/integration.test.ts test/boundary.test.ts
node examples/cycle-demo.ts   # print the A -> B -> A turn/version trace
node examples/reminder-demo.ts # schedule a reminder, unload the actor, fire it
```

## Core model

### Turn — the unit of exclusive state access

A **turn** is one continuous execution fragment of a handler between two
`await` points on actor calls. At any instant each actor has **at most one
segment holding state access**.

- `ctx.getState() / setState() / patchState()` are only legal inside a live
  turn.
- Calling `ctx.call(other, payload)` **commits the current turn** (durably
  persisting dirty state through the injected store), **suspends** the segment
  and releases the state lock.
- When the reply returns, the scheduler grants a **brand-new turn** before the
  awaited promise resolves, so post-`await` code reads the committed snapshot.
- Using the old context while suspended (or after the segment ends) throws
  `TurnEndedError`.

### Reentrancy vs. foreign chains

While an actor is suspended waiting on an outbound call:

- **Descendants of that exact call on the same chain** may re-enter
  immediately (this is what makes A → B → A work). Ancestry is computed from
  the `parentCallId` call graph.
- Every **other call chain queues** and only ever observes fully committed
  turns — never intermediate working state.
- When the suspended original holder resumes, it is scheduled **ahead** of
  foreign waiters (priority resume), so the callback chain finishes in order.

### Committed turns survive later failure

Each turn commit is a durable store write with a monotonically increasing
optimistic version. If a later turn of the same segment throws, the already
committed turns remain visible; the failing turn's uncommitted working copy is
discarded.

### Cancellation

`handle.cancel(reason)` cancels the whole chain:

- Calls that never entered are removed (`call-removed`) and reject with
  `CancelledError`.
- Queued waiters of the chain are purged; running descendants observe the flag
  via `ctx.cancelled` / `ctx.throwIfCancelled()`.
- Suspended segments' awaited outbound calls reject immediately and unwind.
- A reply that arrives afterwards is dropped (`reply-dropped-stale`); it can
  never revive an ended segment.

### Deactivation and generations

An idle actor can be `deactivate()`d (persisted and unloaded). Its next call
**reactivates under a new generation number** with freshly loaded state. A
reply stamped by an old instance is rejected by the generation guard and can
never mutate the new instance.

### One-shot timers (reminders)

A **reminder** is a logical timer owned by one actor. It survives deactivation
and is honoured after the actor is unloaded: execution **reactivates** the
actor if needed.

- A handler stages one inside a live turn with
  `ctx.scheduleReminder({ reminderId, dueAt, payload })`, and may
  `ctx.cancelReminder(id)` in the same turn. The staged row is **not** visible
  to other turns until the turn commits.
- The handler runs with `ctx.reminder` set to
  `{ reminderId, epoch, dueAt, payload }`; `ctx.now()` reads the injected clock
  the runtime uses for due times.
- **Atomic settlement.** The occurrence's consumption marker is folded into the
  handler's *first successful* state write: the business state and the
  `consumed` marker become durable as one commit (`saveWithReminders`). This is
  why a crash has exactly one of two outcomes:
  - **before** that commit → the occurrence is still `pending`, so it is
    re-dispatchable (a "trigger before commit");
  - **after** it → the occurrence is `consumed`, so a restart or a late trigger
    for the same occurrence settles nothing (at most once).
- **Epochs.** Every (re)schedule of a `reminderId` bumps its `epoch`, so
  successive arrangements of the same id are distinguishable. Re-scheduling an
  id whose previous occurrence was consumed yields a new epoch; a late trigger
  carrying the old epoch is rejected as `stale-epoch` and can never settle the
  newer occurrence.
- `runtime.fireDueReminders(now?)` scans the store and executes every due
  occurrence; `runtime.deliverReminder(trigger)` runs one (useful for a late or
  duplicate trigger). Both return a `ReminderDeliveryResult` whose `status` is
  `consumed | interrupted | in-flight | unknown | stale-epoch | already-settled
  | not-due | no-handler`.
- Set `reminderTimer: true` for a real, unref'd timer, or drive time yourself
  with an injected `clock` (all tests do the latter for determinism).

## Injected ports

| Port | Responsibility | Provided adapter |
| --- | --- | --- |
| `StateStore<S>` | `load` + optimistic versioned `save` (compare-and-set) | `InMemoryStateStore` |
| `ReminderStore<S>` | extends `StateStore` with `loadReminders` / `saveWithReminders` (atomic state+reminders) / `listDueReminders` / `listPendingReminders` | `InMemoryStateStore` |
| `ActorTransport` | deliver a request envelope, return a reply envelope | `LocalTransport` (loopback to `runtime.receive`) |
| `ActorHandler<S>` | per-actor-id business logic over `ActorContext` | defined by the caller |

Every reply envelope carries `generation` and `stateVersion`, so reply
attribution (which instance produced it, at what state version) is explicit.
`isReminderStore(store)` tells you whether a store opted into reminders; a
handler that schedules against a plain `StateStore` fails loudly with
`ReminderError` instead of silently dropping rows.

## Observability

Pass an `eventSink` to receive the ordered `RuntimeEvent` stream:
`actor-activated`, `turn-start`, `turn-committed`, `segment-suspended`,
`segment-resumed`, `call-queued`, `call-removed`, `reply-delivered`,
`reply-dropped-stale`, `chain-cancelled`, `segment-completed/failed`,
`actor-deactivated`, plus the reminder events `reminder-scheduled`,
`reminder-cancelled`, `reminder-due`, `reminder-start`, `reminder-consumed`,
`reminder-interrupted` and `reminder-trigger-rejected`. The tests assert turn
order, state versions and reply attribution directly from this stream.

## Layout

```
src/
  types.ts            public type surface + RuntimeEvent union
  errors.ts           runtime error hierarchy
  scheduler.ts        per-actor turn lock, queue, suspension, ancestry policy
  context.ts          handler context; live-turn guard, reminder staging
  reminders.ts        pure reminder-row algebra (epochs, markers, cancellation)
  runtime.ts          activation/generations, turn commit/suspend/resume,
                      cancellation, stale-reply guard, reminder dispatch
  adapters/
    memory-store.ts   versioned in-memory StateStore + atomic ReminderStore (OCC)
    local-transport.ts loopback ActorTransport with optional interceptor
  index.ts            public entry point
test/                 node:test suites (scheduler, integration, boundary,
                      reminders, reminder-boundary, reminder-rebuild)
examples/cycle-demo.ts runnable A -> B -> A trace
```

## Test coverage

- `test/scheduler.test.ts` — serial grant, same-chain reentry vs. foreign
  queueing, priority resume, cancellation purge.
- `test/integration.test.ts` — the full A → B → A cycle with an interleaved
  foreign chain, turn order / state versions / reply attribution, failure
  after resume, suspend+cancel, pre-entry removal, late-reply drop,
  deactivate/reactivate generations.
- `test/boundary.test.ts` — `TurnEndedError` on a suspended context, the
  single-segment state lock, old-generation reply isolation, optimistic store
  conflict.
- `test/reminders.test.ts` — scheduling/replacement/cancellation, atomic
  marker+state commit, interrupt-before vs. interrupt-after commit, unload +
  reactivation, epoch re-scheduling, real timer.
- `test/reminder-boundary.test.ts` — a handler replacing/cancelling its own
  occurrence, a handler with no state change, two runtimes sharing one store,
  inclusive due boundary, occurrence metadata, optimistic conflict on the
  atomic write, misuse errors.
- `test/reminder-rebuild.test.ts` — **the spec's headline scenario**: rebuild
  the runtime on the same local store before and after the occurrence's first
  commit and check reminder visibility + the business counter in both worlds.
