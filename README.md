# view-switch-backfill

A TypeScript module for Node.js that performs a **view switch with old-view
backfill**. When a multicast group shrinks, the survivors must first agree on a
single ending for the old view (every old-view message that any survivor already
saw must be delivered by *all* survivors, exactly once) before the new view
opens.

No build step, no external services, no dependencies. It runs directly on
Node.js 22.18+ (built-in TypeScript type stripping) and is fully exercised by
`npm test` with local, deterministic data.

## The guarantees

The module encodes these invariants directly:

1. **Trusted membership and views.** Views and survivor lists come from a
   trusted management adapter (`TrustedManager`). Survivors never invent
   sequence numbers or membership.
2. **One allocator per view.** Each view owns an independent
   `ViewSequenceAllocator`. A `(view, seq)` pair binds exactly one payload
   fingerprint, forever. Rebinding is rejected.
3. **Contiguous delivery, retained staging.** In normal operation a survivor
   delivers payloads in contiguous sequence order and keeps both delivered and
   staged (out-of-order) payloads for the current view.
4. **Freeze on switch.** Once the manager starts a round, survivors stop sending
   new old-view messages and stop normal application delivery, and freeze their
   local inventory. Control messages keep flowing.
5. **Manifest exchange + backfill.** Survivors exchange frozen manifests with
   each other and the manager. The manager computes the authoritative union of
   all manifests and broadcasts it. Each survivor validates it, asks peers for
   any payload it is missing, and applies the verified payloads.
6. **Sealed ending before the new view.** Every survivor delivers the whole
   sealed union in ascending sequence order (skipping what it already
   delivered), then acks. The new view opens only when all survivors have
   produced the identical ending (matching union digest and prefix).
7. **Explicit loss.** A sequence number allocated in the old view that **no
   survivor held** when manifests froze is recorded as `lost`. A sequence number
   **any survivor delivered** can never be lost.
8. **Late data is refused.** Old-view messages that arrive after the seal and
   are outside the frozen union never reach the application.
9. **One round per old view.** Only one switch round runs per old view at a
   time. A failed round keeps every confirmed fact for a retry with a new round
   number; a stale round's `open-view`/`round-abort` cannot open or disturb a
   newer round.

## Quick start

```bash
npm test        # full deterministic suite (normal, switch, crash, fuzz)
npm start       # run the end-to-end demo described below
```

The demo (`src/demo.ts`) sets up the required story — node `a` delivered an
old-view message, node `b` only staged it, node `c` held it but is removed by
the manager — then switches `v1 -> v2` with survivors `{a, b}` and prints what
each application actually saw. Both survivors seal `v1` with the identical
sequence and nothing is delivered twice:

```
phase 3: trusted manager starts a switch; c is not a survivor
  round 1: v1 -> v2, survivors [a, b], removed [c], highWater 3

  switch ok: true
  sealed old-view deliveries: [1, 2, 3]
  explicitly lost:            []
...
  a: [1, 2, 3]   (now in v2)
  b: [1, 2, 3]   (now in v2)
  c: [1, 2, 3]   (removed, stayed in v1)
```

## Using it

```ts
import { TrustedManager, Survivor, InMemoryTransport } from './src/index.ts';

const transport = new InMemoryTransport();
const views = [
  { view: 'v1', members: ['a', 'b', 'c'] },
  { view: 'v2', members: ['a', 'b'] },      // c is removed
];
const manager = new TrustedManager({ transport, views });

const a = new Survivor({ id: 'a', view: 'v1', transport, adapter: manager });
const b = new Survivor({ id: 'b', view: 'v1', transport, adapter: manager });
const c = new Survivor({ id: 'c', view: 'v1', transport, adapter: manager });

// Normal phase: allocate through the trusted manager, deliver in order.
a.publish({ tag: 'op', body: { n: 1 } });
transport.drain();

// Switch: the manager freezes the old allocator and asks survivors to seal.
manager.requestSwitch();
transport.drain();

console.log(manager.outcome);          // { ok: true, sealed: {...}, ... }
console.log(a.sealedViews.get('v1'));  // identical on a, b, and c's survivors
```

`createCluster({ views })` (in `src/cluster.ts`) is a convenience helper that
wires a manager and all survivors together and records per-node delivery logs.

### Driving failures

`installDropRules(transport)` (in `src/sim.ts`) lets you drop specific messages
to reproduce loss, stalls and crashes deterministically. `manager.tick()` fails
a stalled round; `manager.retry()` starts a fresh round that supersedes it while
survivors carry forward every confirmed fact. `Survivor#snapshot()` /
`Survivor.restore()` model crash/restart; `cluster.crashAndRestore(id)` does both.

## Design notes

### Why the manager computes the union

Survivors exchange manifests peer-to-peer, but the trusted manager is the single
source that *freezes* the round's authorized survivor list and high-water mark.
It gathers all manifests, computes the union and lost set, and broadcasts the
sealed set. Survivors independently re-derive the union from their own frozen
manifest plus the peer manifests they received and reject any sealed set whose
digest disagrees — defense in depth, not blind trust.

### Delivery accounting

A survivor keeps two facts about the old view: `inventory` (every payload it
holds, delivered or staged) and `deliveredOrder` (what the application saw, in
order). At seal time it delivers each union entry it has not yet delivered, in
ascending order, then emits a `SealAck` with the union digest, prefix and count.
Because the union is identical at every survivor and already-delivered entries
are skipped, no old-view payload is ever delivered twice.

### Lost vs. delivered

`computeLost(highWater, union)` lists allocated numbers absent from the union:
these were held by *no survivor* at freeze time and are explicitly lost. A
number held (hence delivered) by any survivor is in the union, so it can never
be lost. Payloads only a *removed* node held are outside the survivor union and
are therefore reported lost for the survivors — which is the correct outcome,
since that node is no longer part of the group.

### Round identity

Every control message carries `(round, view)`. A survivor tracks the highest
round accepted per old view. Same-round duplicates are idempotent; strictly
older rounds are rejected; a strictly newer round from the trusted manager is a
retry that supersedes the stalled one. `open-view` must match the sealed round
*and* the exact sealed digest, so an old round's answer can never open a newer
view.

## Layout

```
src/
  protocol.ts    wire types, manifest freezing, control-message guards
  allocator.ts   per-view sequence allocator with immutable bindings
  digest.ts      deterministic serialisation + SHA-256 fingerprints
  union.ts       authoritative union / lost-set computation + seal digest
  transport.ts   deterministic FIFO in-memory transport (swappable)
  survivor.ts    the survivor state machine (normal / switching / sealed / halted)
  manager.ts     trusted adapter: membership, allocators, round orchestration
  cluster.ts     convenience wiring of manager + survivors
  sim.ts         drop-rule fault injection
  index.ts       public API barrel
  demo.ts        end-to-end walkthrough (npm start)
test/
  *.test.ts      node:test suites
```

## Requirements

- Node.js **22.18+** (uses built-in TypeScript type stripping and `node --test`).
- No `npm install` is required; there are no dependencies.
