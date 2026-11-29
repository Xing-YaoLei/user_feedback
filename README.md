# Turn-based Reentrant Actor Runtime (Node.js / TypeScript)

A small, dependency-free Actor runtime for Node.js built around **explicit turn
boundaries**, **same-chain reentrancy**, **serial per-actor state access**,
**cancellation propagation** and **actor generations**.

It answers one specific concurrency problem:

> One logical actor mutates its own state serially, but when actor A calls
> actor B, B may call back into A along the *same* call chain. Meanwhile other
> call chains must keep queueing, and observers must never see a half-finished
> turn.

The runtime owns scheduling and invariants; persistence and transport are
**injected by the caller**, so there are no sockets, databases or timers baked
in. All tests use local synthetic data and adapters.

## Running

Requires Node.js ≥ 22.6 (uses the built-in TypeScript type-stripping — no
compiler or `node_modules` install needed).

```bash
npm test          # node --test, real assertions, non-zero exit on failure
node examples/cycle-demo.ts   # print the A -> B -> A turn/version trace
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

## Injected ports

| Port | Responsibility | Provided adapter |
| --- | --- | --- |
| `StateStore<S>` | `load` + optimistic versioned `save` (compare-and-set) | `InMemoryStateStore` |
| `ActorTransport` | deliver a request envelope, return a reply envelope | `LocalTransport` (loopback to `runtime.receive`) |
| `ActorHandler<S>` | per-actor-id business logic over `ActorContext` | defined by the caller |

Every reply envelope carries `generation` and `stateVersion`, so reply
attribution (which instance produced it, at what state version) is explicit.

## Observability

Pass an `eventSink` to receive the ordered `RuntimeEvent` stream:
`actor-activated`, `turn-start`, `turn-committed`, `segment-suspended`,
`segment-resumed`, `call-queued`, `call-removed`, `reply-delivered`,
`reply-dropped-stale`, `chain-cancelled`, `segment-completed/failed`,
`actor-deactivated`. The tests assert turn order, state versions and reply
attribution directly from this stream.

## Layout

```
src/
  types.ts            public type surface + RuntimeEvent union
  errors.ts           runtime error hierarchy
  scheduler.ts        per-actor turn lock, queue, suspension, ancestry policy
  context.ts          handler context; live-turn guard on every state op
  runtime.ts          activation/generations, turn commit/suspend/resume,
                      cancellation, stale-reply guard
  adapters/
    memory-store.ts   versioned in-memory StateStore (OCC)
    local-transport.ts loopback ActorTransport with optional interceptor
  index.ts            public entry point
test/                 node:test suites (scheduler unit, integration, boundary)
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
