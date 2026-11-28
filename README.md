# causal-delivery

A small, dependency-free causal delivery engine for Node.js, written in
TypeScript and runnable directly with Node's built-in type stripping (no
compiler, no install step).

It answers one question precisely: **may this event be handed to the
application yet?**

An event is handed to the injected callback only when *every* causal
predecessor is already accounted for — either actually delivered and confirmed,
or covered by a valid skip proof from the filter layer, bound to the active
subscription revision. Sequence gaps are never papered over with a maximum.

---

## Quick start

Requires Node.js >= 22.6 (this repo was verified on Node 26). Nothing to
install.

```bash
npm test        # full suite: unit + interleaving + crash/replay
npm run demo    # runnable scenario in examples/demo.ts
```

```ts
import { CausalDelivery } from "./src/index.ts";

const engine = new CausalDelivery({
  publishers: ["alpha", "beta"],   // fixed roster; generations frozen at construction
  capacityBytes: 64 * 1024,        // backlog metered in real payload bytes
  deliver: async (event) => {
    // Confirm by resolving; throw/reject to leave the event pending.
    console.log(event.publisher, event.seq, event.payloadBytes, event.vector);
  },
});

engine.ingest({ publisher: "beta", seq: 1, vector: { alpha: 3 }, payload: "b1" });
engine.ingest({ publisher: "alpha", seq: 3, payload: "a3" });

// alpha positions 1..2 were filtered out of this subscription: prove it.
engine.addSkipProof({ publisher: "alpha", fromSeq: 1, toSeq: 2 });

await engine.drain(); // delivers alpha#3, then beta#1 (its vector is now met)
```

---

## The model

**Identity.** An event is identified by `(publisher, generation, seq)`. The
publisher roster and each publisher's generation are fixed at construction;
an event or proof naming a wrong generation is an input error.

**Dependencies.** Each event carries:

- an implicit same-source prefix — to deliver `alpha#N`, positions `1..N-1` of
  `alpha` must be covered. This cannot be waived by the vector.
- an explicit dependency vector — `{ src: N }` means "everything from `src` up
  to N", i.e. the continuous prefix `1..N` of that source.

A same-source vector entry must be **strictly** below the event's own `seq`
(`INVALID_SELF_DEPENDENCY` otherwise). Zero entries mean "no dependency".

**Coverage vs. delivery.** Two different frontiers are tracked per source:

- `coveredPrefix` — the largest N such that `1..N` is fully covered by a
  confirmed delivery *or* a valid skip proof.
- `deliveredFrontier` — the largest N such that `1..N` was *actually delivered
  and confirmed*.

If positions 1..2 are proven skipped and 3..4 were delivered, `coveredPrefix`
is 4 but `deliveredFrontier` is 0. A hole always stops both frontiers at the
first uncovered position — a higher sequence number seen later never stands in
for continuous progress.

**Skip proofs.** A proof `{ publisher, fromSeq, toSeq, revision? }` states that
those positions were filtered out and need no delivery. If `revision` is
omitted it binds to whatever revision is current when the proof is accepted.

**Revisions.** `switchRevision(id)` starts a fresh, fully independent
subscription state: no pending events, proofs, or frontiers carry over. A proof
explicitly naming a retired revision is recorded against *that* revision only
and reported as `stale`; it cannot release anything in the new revision.
Revision ids are immutable — re-selecting an existing id is rejected.

**Backlog metering.** `capacityBytes` is measured in real payload bytes (UTF-8
for strings). When full, new payloads are `rejected`, but skip proofs and
delivery confirmations are still accepted — those are what free the blockage.
Rejected events leave no state behind.

---

## Errors

Input problems throw `InputError` with a stable `code`, never a silent drop:

| code | meaning |
| --- | --- |
| `UNKNOWN_PUBLISHER` | publisher (or vector source) not in the roster |
| `GENERATION_MISMATCH` | event/proof names a different generation than the roster |
| `INVALID_SEQUENCE` | `seq` is not a positive integer |
| `INVALID_SELF_DEPENDENCY` | same-source vector entry is `>= seq` |
| `INVALID_VECTOR` | vector is malformed or names an unknown source |
| `DUPLICATE_CONFLICT` | same identity already accepted with **different** bytes |
| `PROOF_CONFLICT` | a proof overlaps an accepted visible event, or an event arrives inside an already filtered/delivered range |
| `INVALID_PROOF` | malformed skip-proof interval |
| `UNKNOWN_REVISION` | proof or snapshot names a revision that does not exist |
| `REVISION_EXISTS` | re-selecting a revision id |

Duplicates with identical bytes are deduped (`status: "duplicate"`), not
re-queued. Duplicates with different bytes are `DUPLICATE_CONFLICT` — the
payload is reported rather than swallowed.

---

## Inspecting state

```ts
engine.pendingRequirements();      // per pending event: { missing, ready, status }
engine.missingFor("alpha", 5);     // [{ source, fromSeq, toSeq }, ...]
engine.snapshot();                 // per-source frontiers, ranges, pending bytes
engine.backlogBytes;
```

`missing` is the exact set of causal intervals an event is still waiting on,
grouped per source. Example: `[{ source: "alpha", fromSeq: 1, toSeq: 2 }]` means
"needs alpha 1 and 2". Backfilling that one filtered range releases exactly the
events whose dependencies it satisfies; other sources keep flowing
independently.

---

## Delivery & confirmation

`drain()` walks the roster in order, then ascending sequence, repeating until
it reaches a fixpoint. An event leaves the backlog **only after** the callback
resolves; a thrown/rejected callback leaves it pending with its bytes still
counted and reports it under `failed`. Each event is attempted at most once per
`drain()` call.

- Re-entrant `drain()` (e.g. called from inside a callback) returns
  `skipped: "drain-in-progress"` instead of interleaving passes.
- Switching revision from inside a callback halts the drain with
  `halted: "revision-switched"`; the retired revision keeps its remaining
  pending events frozen and the new revision is unaffected.

Payloads are copied on the way in and on the way out, so neither the caller's
buffer nor a callback scribbling on `event.payload` can corrupt stored bytes.

---

## Layout

```
src/types.ts      public type surface
src/errors.ts     InputError + codes
src/intervals.ts  IntervalSet (coalesced intervals, prefix/holes/intersection)
src/engine.ts     CausalDelivery
src/index.ts      package entry
examples/demo.ts  runnable end-to-end scenario
test/             unit + integration (interleaving, crash/replay) tests
```

`npm test` runs `node --test "test/**/*.test.ts"` and exits nonzero on any
failure. The integration tests use a workspace-local durable adapter under
`.tmp/` (git-ignored) and never touch a shared system temp root or external
service.
