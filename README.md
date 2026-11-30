# Replicated Interest Set — a convergent CRDT for interest subscriptions

A small, dependency-free Node.js/TypeScript module that lets several replicas
(geographic regions) add and retract subscriptions to a shared set of
**interests**. Replicas may be disconnected; messages may be lost, reordered and
duplicated. When communication resumes, every replica converges to the same
interest set.

The merge is a CRDT with three algebraic guarantees:

| Property | Meaning |
| --- | --- |
| Idempotent | Redelivering a message has no effect. |
| Commutative | Any delivery order yields the same result. |
| Associative | Any grouping/ batching of merges yields the same result. |

It also supports **causal summaries**, **minimal increments**, **tombstone
reclamation**, **retirement**, **checkpoint-based reintegration**, and
**subscription rebinding** (a stable business subscription whose interest topic
is rebound concurrently across regions, converging to one topic per view).

---

## Quick start

Requires Node.js ≥ 22.6 with built-in TypeScript support (developed on Node 26).
No `npm install`, no compiler, no external services.

```bash
npm test      # full test suite (real assertions, non-zero exit on failure)
npm run demo  # three-region narrative with assertions, prints progress
```

Use as a library:

```ts
import { Cluster, StaticMembership, syncAndCollect } from "./src/index.ts";

const cluster = new Cluster(["eu", "us", "apac"]);
cluster.get("eu").add("interest:carbon-credits");   // returns the immutable AddOp
cluster.get("us").retract("interest:carbon-credits"); // retracts only what `us` observed

// Exchange based on causal summaries — only missing history is sent.
const membership = new StaticMembership(["eu", "us", "apac"]);
const { gc } = syncAndCollect(cluster, membership);

console.log(cluster.get("apac").interests()); // ["interest:carbon-credits"]
```

---

## Data model

### Interests and operations

- An interest has an **immutable string id** (`InterestId`).
- A replica has an **immutable string id** (`ReplicaId`).
- A subscription has an **immutable string id** (`SubscriptionId`); its
  selected topic may be rebound (see below).
- Every operation has an **immutable identity** `(replicaId, seq)`, where `seq`
  is the **monotonically increasing** per-replica sequence number assigned when
  the operation is accepted.

Three operation kinds:

```ts
interface AddOp     { kind: "add";     id: OpId; interest: InterestId }
interface BindOp    { kind: "bind";    id: OpId; subscription: SubscriptionId; interest: InterestId; revision: number }
interface RetractOp { kind: "retract"; id: OpId; targets: OpId[] }
```

A retraction names the **exact add identities the retracting replica had
already observed**. Adds it never observed are not named, so:

- **concurrent, unobserved adds survive** a retraction, and
- **a retraction wins forever** over the adds it names — a late copy of a
  retracted add is permanently dead and cannot resurrect it.

Visibility is derived from a grow-only token set plus a grow-only tombstone set.
Because both only grow and visibility is a pure function of them, the three
algebraic guarantees follow:

```
visible(I)  ⇔  ∃ token for I that no tombstone names
```

### Subscriptions: stable identity, rebindable topic

A business **subscription** (`SubscriptionId`) has an immutable identity, but
the interest topic it points at can be rebound — concurrently, in different
regions. Rebinding is a third operation kind:

```ts
interface BindOp {
  kind: "bind";
  id: OpId;
  subscription: SubscriptionId; // stable identity
  interest: InterestId;         // new topic
  revision: number;             // ordering generation
}
```

`Replica.bind(subscription, interest, revision?)` emits a `BindOp`. Without an
explicit revision it uses one greater than the newest revision this replica has
**observed** for that subscription, so a rebind issued after seeing a newer
binding always carries a higher revision. An explicit revision that does not
exceed the observed one is rejected (`bind` throws) — "later" cannot silently
lose to "newer".

Bindings are a last-writer-wins register ordered by:

1. **revision** (higher wins), then
2. the **stable replica id** (lexicographically greater wins) to break
   same-revision ties from concurrent, disconnected rebinds, then
3. the sequence number as a deterministic last resort.

That single total order (`compareBindings` / `bindingOutranks`) is applied
identically by local application, out-of-order incremental replay, and
checkpoint import, so every view selects the same topic.

A view therefore resolves each subscription to **exactly one** topic:

```ts
replica.bind("sub:42", "interest:east");
replica.bind("sub:42", "interest:west"); // revision bumps; east is replaced
replica.subscriptionTopics(); // ["interest:west"]
replica.topicOf("sub:42");    // "interest:west"
replica.selectedTopics();     // add-token topics ∪ one topic per subscription
```

Multiple subscriptions may independently select the **same** topic; that still
counts once in `selectedTopics()`. A subscription never contributes two topics
at once however often it is rebound. A topic stops being selected once its last
referencing identity — an add token or a subscription — goes away.

`Checkpoint` carries the resolved winning binding per subscription, and
`Replica.fromCheckpoint` imports it through the same ordering, so a checkpoint
and a full log replay always agree. Binding operations are retained in the log
like retractions, so incremental sync can repair a peer that missed a rebind
even when the locally selected topic did not change.

### Causal summary
`Replica.summary()` reports, per origin replica:

- `contiguousThrough` — highest `n` such that **every** sequence `1..n` is
  incorporated (the contiguous known history),
- `holes` — ranges **above** that prefix that are known even though history in
  between is still missing,
- `floor` — the reclaimed watermark (history below it has been forgotten, but
  stale operations are still rejected).

This distinction lets a peer request **exactly** the ranges it lacks.

`Replica.missing()` reports the ranges a replica still lacks, up to the highest
sequence it has ever observed. It never invents "missing" beyond what it has
seen.

### Minimal increments

```ts
const ops = cluster.get("eu").exportIncrement(cluster.get("us").summary());
cluster.get("us").importIncrement(ops);
```

`exportIncrement(peerSummary)` returns only retained operations whose sequence
ranges the peer does not already cover. Normal sync therefore exchanges **only
required history**, not the whole log.

---

## Reclamation, the active roster and retirement

The caller — not the replicas — is the authority for two facts:

1. the **active roster** (`MembershipAdapter.activeReplicas()`), and
2. **explicit retirement notices** (`MembershipAdapter.retirements()`).

`StaticMembership` is a ready-made implementation for tests and demos.

### Active-but-disconnected replicas hold reclamation back

An active replica that is temporarily unreachable **stays on the roster**. It
reports a low contiguous coverage, so the reclamation watermark (the minimum
contiguous coverage across **all active replicas**) cannot pass it. Per-token
tombstones are retained. This is required: a live replica might still replay
history whose tombstones would otherwise be forgotten.

Once *every* active replica has acknowledged a deletion range:

- per-token tombstones inside that range are **folded** into compact per-origin
  **dead ranges** / floors,
- retained log entries at or below the watermark are dropped,
- stale operations are still rejected via the retained floor and dead ranges.

### Retirement and reintegration

`Cluster.retire(id)` (or a caller-supplied notice) freezes the identity's
high-water mark, removes it from the roster, and invalidates its messages on
every known replica. A retired identity no longer blocks reclamation.

A retired replica **returns under a brand-new identity** from a **full
checkpoint**:

```ts
const replica = cluster.reviveFromCheckpoint("c2", "a"); // bootstrap from "a"
```

The new identity starts with the checkpoint's materialized content (tokens,
dead ranges, floors, summaries, retirement notices). Messages still travelling
under the **old identity** stay invalid, because retirement notices are carried
into the checkpoint and applied by every recipient.

A **crash restart under the same identity** (crash recovery, not retirement)
reuses the checkpoint's sequence counter, so it never re-issues a sequence
number it already published.

### Safety invariant

Reclamation must never drop history an active replica still needs. The test
suite asserts `Cluster.unsuppliableHistory()` is always empty after arbitrary
random activity + recovery. If a replica nevertheless falls behind a reclaimed
floor (e.g. it was dormant past a checkpoint boundary),
`Cluster.needsCheckpoint(from, to)` reports it: such a peer must bootstrap from
a checkpoint, not receive an increment.

---

## The three-region demonstration

`npm run demo` (also asserted in `test/scenario.test.ts`) runs:

1. `eu`, `us`, `apac` each **add**, **retract** and **re-add** the same
   interest. `apac` retracts before observing `eu`'s first add, so `eu`'s add
   survives that retraction.
2. An increment is **reversed and duplicated** before delivery; visibility is
   unaffected.
3. `apac` falls behind while still active: the **stable boundary is held
   back** and per-token tombstones are retained.
4. `apac` reconnects; a **minimal increment** repairs it; the boundary
   advances and tombstones are **folded away**.
5. **Pre-reclamation stale adds** are re-delivered to every region and
   **cannot revive** the retracted add (they are refused as `settled` /
   `retracted`).
6. All regions **converge**; missing ranges are empty; retained per-token
   history is compact while a rejecting floor/dead-range remains.
7. A **subscription** is rebound concurrently in two disconnected regions from
   the same old topic to different new topics at the same revision; after
   exchange both pick the replica-id tie-break winner. A lagging region is
   retired, reclamation folds clean history, and it reintegrates from a
   **checkpoint** under a new identity selecting the **same** new topic. The
   old topic stays visible only while a second subscription still references
   it, and disappears once that identity moves away. See
   `test/rebind.test.ts`.

---

## API surface (`src/index.ts`)

- **Model**: `InterestId`, `ReplicaId`, `OpId`, `SeqRange`; range algebra
  (`normalizeRanges`, `unionRanges`, `subtractRanges`, `rangesCover`).
- **Ops**: `AddOp`, `RetractOp`, `Op`, `ApplyOutcome`, `ApplyStatus`.
- **Summary**: `ReplicaSummary`, `SourceSummary`, `RetirementNotice`,
  `coverageOf`, `missingRanges`, `summaryCovers`.
- **Replica**: `Replica` with `add`, `retract`, `retractTokens`, `bind`, `apply`,
  `importIncrement`, `exportIncrement`, `planIncrement`, `interests`, `has`,
  `subscriptionTopics`, `topicOf`, `bindingOf`, `subscriptions`,
  `selectedTopics`, `selects`, `bindingCount`, `summary`, `sourceSummary`,
  `missing`, `checkpoint`, `fromCheckpoint`, `retireIdentity`, `reclaimTo`,
  `requiresCheckpoint`.
- **Cluster**: `Cluster`/`createCluster` with `register`, `attach`, `stage`,
  `deliver`, `reorderMailbox`, `duplicateMailboxEntry`, `exchange`, `retire`,
  `reviveFromCheckpoint`, `collectGarbage`, `unsuppliableHistory`,
  `needsCheckpoint`, `selectedTopicsOf`, `topicOf`; plus `converged` and
  `selectedConverged`.
- **Ops**: `AddOp`, `BindOp`, `BindingValue`, `RetractOp`, `Op`, `ApplyOutcome`,
  `ApplyStatus`; binding order (`compareBindings`, `bindingOutranks`).

## Layout

```
src/        library modules (types, ops, summary, replica, cluster, adapter)
test/       Node test-runner suites (merge, rebind, faults, reclaim, crash,
            adapter, safe-point, model, scenario, ...)
demo/       runnable narrative (demo/scenario.ts)
```

## Design notes

- **Why retract targets are explicit ids, not "all matching interests"**:
  an id list commits the retractor to exactly what it observed, making
  concurrent adds immune and late adds unable to resurrect.
- **Why floors and dead ranges survive reclamation**: they are the compact
  causal summary that still rejects stale operations after per-token
  tombstones are gone.
- **Why the roster gates reclamation**: it is the only sound way to know that
  no live replica still needs the history; a disconnected-but-active replica
  must not be forgotten.
- **Why a returning replica gets a new identity + checkpoint**: replaying an
  old identity's history through a reclaimed gap is unsafe; a checkpoint is a
  materialized snapshot that crosses the gap atomically.
- **Why rebinding is a `(revision, replicaId)` total order**: concurrent
  rebinds of one stable subscription must converge to one topic in every view.
  Revision captures "issued after observing a newer binding"; the stable
  replica id deterministically breaks same-revision ties, so arrival order and
  checkpoint-vs-replay never change the outcome.
