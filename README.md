# Reliable broadcast state kernel (n = 3f + 1)

A Byzantine-fault-tolerant reliable-broadcast kernel for Node.js, written in
TypeScript and runnable directly with Node's built-in type stripping (no build
step, no dependencies). Four members, at most one faulty (`f = 1`).

The scenario the task asks for — a source that ships *different* payloads to
different brokers while the network still hands everybody a quorum of its
messages — is exactly the case Bracha-style broadcast is built to survive, and
it is the first thing the test suite runs.

## Run it

```bash
npm test          # full suite: 59 real assertions, exits non-zero on failure
npm run demo      # the forked-source + duplicated-majority scenario, printed
```

Requires Node ≥ 22.6 (this repo was verified on Node v26.8.1). There are no
runtime or dev dependencies; `npm install` is not needed.

## What is guaranteed

For each broadcast instance — a `(source, seq)` pair registered once by its
source:

| Property | Meaning |
| --- | --- |
| **Validity** | A correct source that broadcasts `v` eventually has every correct member deliver `v`. |
| **Agreement** | No two correct members deliver different values for one instance. |
| **Totality** | If any correct member delivers, every correct member eventually delivers. |
| **Integrity** | Each correct member delivers a given instance at most once, and only a value that was actually proposed. |
| **Non-blocking on a faulty source** | A faulty source may stall *its own* instance forever; it can never make correct members disagree. |

The transport is trusted only for two things: it authenticates the sender, and
it eventually delivers every message sent between correct members. It may
reorder and duplicate freely.

## How it works

Per instance `(S, k)`:

1. **PROPOSAL** — only `S` may send it. A correct member accepts the first
   proposal it sees for `(S, k)` and ignores any later, different one. A source
   that forks can therefore only make each member relay one value.
2. **RELAY** — a correct member relays its accepted value once, and at most once
   per instance, ever. Relays carry the payload.
3. **READY** — sent at most once, on either:
   * a **relay quorum** of `2f+1` *distinct* senders for one value id, or
   * a **ready quorum** of `f+1` *distinct* senders for one value id.

   A READY is amplification, never proof, and it names exactly one value id.
4. **DELIVER** — only on `2f+1` distinct READYs for the same value id, with the
   payload in hand. That is the only call into the application.

**Why agreement holds.** Two delivery quorums (`2f+1` of `3f+1`) overlap in at
least `f+1` members, so they share a *correct* member; a correct member readies
at most one value id per instance. And a relay quorum also contains `f+1`
correct relays, so a source that forks cannot gather relay quorums for two
different values. Hence at most one value id can ever reach a delivery quorum.

**Why totality holds.** The moment one correct member delivers, its READY has
already reached all correct members (the transport delivers eventually). Each
of them sees `f+1` matching READYs, amplifies, and reaches the delivery quorum;
the payload rides along in the READYs, so no member can be stuck without it.

### Evidence is per value id, per distinct sender

* `relayBy[sender]` and `readyBy[sender]` record the single value a member has
  contributed; a repeat is counted once, and a *different* value from the same
  member is rejected as a conflict, never added to another value's tally.
* Every value id is `SHA-256(instance id ‖ canonical payload)`. Evidence for
  value `A` in instance `(S,k)` can never count towards value `B`, nor towards
  an identically-shaped payload in a different instance.
* A READY carries the payload it refers to, and receivers re-derive the id and
  reject any mismatch. So a READY cannot smuggle in a different value, and a
  member that never saw the PROPOSAL can still deliver.

### Payload comparison

`canonicalEncode` gives a deterministic, injective, key-order-independent
encoding over a strict value domain: `null`, booleans, finite numbers (`-0`
normalised), bigints, strings, dense arrays, plain objects and valid `Date`s.
Functions, symbols, `undefined`, `NaN`/`Infinity`, `Map`/`Set`, class instances,
accessor properties and cyclic objects are **rejected**, not coerced — a lossy
comparison would be a correctness hole, not a convenience. Encoding aborts once
it exceeds the message-size budget, so a hostile payload cannot force unbounded
work.

### Bounds and admission

* **`maxMessageBytes`** (default 8192) caps every inbound and outbound message;
  oversize broadcasts throw `MessageTooLargeError` before any state is created.
* **Protocol state** exists only for *admitted* instances: instances this member
  broadcasts, instances whose source's proposal it accepted, or instances whose
  evidence already crossed an admission threshold (`f+1` matching READYs or
  `2f+1` matching RELAYs — either proves a correct member engaged, so faulty
  members alone cannot fill the table).
* **`maxActiveInstances`** (default 64) caps live protocol state. Running out
  only rejects *new* broadcasts (`CapacityExceededError`) and new admissions;
  messages for an already-admitted instance are always processed, and a
  completed instance frees its slot for waiting work.
* **`maxPendingEntries`** (default 256) caps the evidence cache for
  not-yet-admitted instances. Eviction is **per sender**: a member's quota only
  evicts its own oldest entry, and global pressure evicts from the largest
  pile. A flooding member therefore cannot erase another member's early
  evidence — which is precisely the evidence an admitted instance may still
  need.

## Using it

```ts
import { BroadcastNode, ControlledNetwork, seededRandom } from "./src/index.ts";

const members = ["a", "b", "c", "d"];
const network = new ControlledNetwork(members, { random: seededRandom(1) });
const node = new BroadcastNode({
  self: "a",
  members,
  transport: network.transportFor("a"),
  deliver: (instance, value) => console.log("delivered", instance, value),
});

const id = node.broadcast({ hello: "world" }); // "a@0"
network.drainFully("shuffle");
```

To model a Byzantine member, construct a `Cluster` with that member declared
faulty and drive it through `cluster.adversary(id)` (`propose`, `relay`, `ready`,
`readyMismatched`). See `examples/demo.ts` for the full fork-and-flood scenario.

### Public surface

| Module | Purpose |
| --- | --- |
| `src/kernel.ts` | `BroadcastNode` — the protocol state machine, admission, bounds, metrics, inspection. |
| `src/protocol.ts` | Wire types: `Message`, `InstanceRef`, `Transport`, payloads. |
| `src/value.ts` | Canonical encoding, payload equality, instance-bound value ids. |
| `src/transport.ts` | `ControlledNetwork` — deterministic reorder/duplicate/hold delivery. |
| `src/sim.ts` | `Cluster` and `Adversary` — multi-member simulation helpers. |
| `src/index.ts` | Re-exports for callers. |

`BroadcastNode` exposes `broadcast(value)`, `receive(message)`, `close()`,
`hasDelivered(id)`, `inspect()`, `inspectInstance(id)`, `evidence(id)`,
`activeInstanceCount`, `pendingEntryCount` and `metrics`. `receive` is
re-entrant-safe: a transport that delivers synchronously cannot nest protocol
steps.

## Tests

`npm test` (Node's built-in test runner, TypeScript strip mode):

* `test/value.test.ts` — canonical form, collisions, rejected domain, instance
  binding.
* `test/kernel.test.ts` — quorum arithmetic, per-sender dedup, conflicting
  evidence, malformed/oversize/foreign messages, capacity.
* `test/cluster.test.ts` — four-member scenarios, crash, reorder/duplication
  seeds, Byzantine replay, forking.
* `test/scenario.test.ts` — the requested controlled run: forked source plus a
  faked majority, then a correct source; randomized fork attempts.
* `test/bounds.test.ts` — flood resistance, per-sender eviction, randomized
  operations under tight caps.
* `test/transport.test.ts` — sender authentication, packet freezing, hold,
  duplication, reproducible shuffling, synchronous-delivery transport.

All temporary data is in-memory; nothing is written outside the workspace.

## Notes and limits

* The kernel assumes the classic partially-synchronous model with `n = 3f + 1`
  and authenticated links; it does not attempt to solve consensus among
  *multiple* sources (each instance has exactly one source by construction).
* `READY` carries the payload. This trades a little bandwidth for totality
  without a separate payload-fetch round, which is what lets a member that never
  received the PROPOSAL still deliver.
* A faulty source can always stall its own instance by withholding proposals;
  that is permitted by the spec and covered by tests.
