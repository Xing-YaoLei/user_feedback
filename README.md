# Contract-Adaptation Bus

An event bus that adapts one published message to each subscriber's declared
version contract **before** delivery. A subscriber never receives a message in
a version it did not ask for, and never loses a field it declared as required —
as long as a qualified conversion path exists.

Zero dependencies. Node.js >= 20 (developed and tested on Node 26).

```js
import { createBus } from 'contract-adaptation-bus';

const bus = createBus({
  graph: {
    steps: [
      // cheap direct route that drops `amount`
      { id: 1, from: 'order.v1', to: 'order.v2', cost: 1, retains: ['orderId'],
        convert: (p) => ({ orderId: p.orderId }) },
      // pricier route that keeps everything
      { id: 2, from: 'order.v1', to: 'order.v3', cost: 2, retains: ['orderId', 'amount'],
        convert: (p) => ({ ...p, currency: 'EUR' }) },
      { id: 3, from: 'order.v3', to: 'order.v2', cost: 2, retains: ['orderId', 'amount'],
        convert: (p) => ({ ...p, compact: true }) },
    ],
  },
});

bus.subscribe({ id: 'legacy', accepts: 'order.v2', requiredFields: ['orderId', 'amount'] });

const result = bus.publish({
  version: 'order.v1',
  payload: { orderId: 'ORD-1', amount: 42 },
});

// legacy receives order.v2 built through steps [2, 3] (cost 4), not the
// cheaper [1] (cost 1) that would have dropped `amount`.
```

---

## Concepts

### Publication

```js
bus.publish({
  version: 'order.v1',      // required: the message's source version
  payload: { ... },         // required: plain object
  id: 'external-id',        // optional; auto-generated otherwise
  headers: { traceId: 'x' } // optional metadata copied to every delivery
});
```

The payload is deep-cloned once at `publish()` entry. Mutating your own object
afterwards cannot change what was adapted or delivered, and the frozen copy is
included in the result for retries.

### Subscriber contract

```js
bus.subscribe({
  id: 'legacy',                    // optional; defaults to sub-N
  accepts: 'order.v2',             // string or string[] of acceptable versions
  requiredFields: ['orderId'],     // optional; fields that must survive adaptation
  mustDeliver: true,               // optional; see "Must-deliver holds"
  handler: (message, meta) => {},  // optional; called only on successful delivery
});
```

`subscribe()` returns `{ id, unsubscribe }`. Contracts are copied on
registration, so mutating the object you passed in has no effect. Duplicate ids
are rejected with `BusConfigError`.

### Conversion graph

```js
{
  steps: [
    {
      id: 7,                          // non-negative integer, unique, used for tie-breaks
      from: 'order.v1',               // source version
      to: 'order.v2',                 // target version
      cost: 2,                        // finite, non-negative (default 0)
      retains: ['orderId', 'amount'], // fields this step promises to keep
      convert: (payload, context) => ({ ...payload, ... }),
      label: 'compact'                // optional, purely informational
    },
    ...
  ]
}
```

The graph is a directed multigraph whose nodes are version names. A bare array
of steps is also accepted. Invalid graphs (negative/non-finite cost, duplicate
step ids, malformed versions, non-function `convert`) throw `BusConfigError` at
construction/`updateGraph` time.

`convert` may either return a new plain object or mutate its argument and return
`undefined`. It receives a per-step `context`:

```js
{
  publicationId, sourceVersion, subscriberId, targetVersion,
  requiredFields, pathIndex, stepId, step, timestamp
}
```

Every conversion runs on the subscriber's own clone, so one subscriber's
conversion can never leak into another's message.

### Path selection

For each subscriber and publication, the planner finds a **qualified** path:
one that starts at the publication's source version, ends at a version the
subscriber accepts, and where every step on it declares it retains all the
subscriber's required fields. Fields that are required but absent from the
source payload make the branch unroutable (no conversion can invent a field it
is asked to retain).

Qualified paths are ranked by, in order:

1. **lowest total cost**
2. **fewest steps**
3. **lexicographically smallest sequence of step ids** (compare position by
   position; an earlier smaller id wins)

A zero-step path (source version already accepted) costs 0 and therefore beats
every multi-step route. The search is a Dijkstra over the composite key, so
non-negative costs of any magnitude and cycles are handled correctly.

### Delivery result

```js
{
  id, sourceVersion, timestamp,
  status,        // 'delivered' | 'partial' | 'failed' | 'pending'
  deliveries: [
    {
      subscriberId,
      targetVersion,
      path: [{ id, index, from, to, cost, retains, label }, ...],
      retainedFields,   // intersection of source fields and every step's retains
      message,          // the adapted payload
      meta              // the same metadata handed to the handler
    }
  ],
  failures: [...],    // see below
  heldBranches,       // non-empty only when status === 'pending'
  pending,            // null, or { reason, failedSubscriberIds, retryPublication }
  publication         // frozen copy of the source publication (for retries)
}
```

`status`:

| status | meaning |
| --- | --- |
| `delivered` | every routed branch delivered and no failure occurred |
| `partial` | some branches delivered, some failed (no must-deliver failure) |
| `failed` | nothing delivered and at least one branch failed |
| `pending` | a must-deliver branch failed; **nothing** was delivered |

### Failures

Each failure names the subscriber and, for conversion failures, the exact step
that got stuck:

```js
// conversion failure
{ type: 'conversion', subscriberId, mustDeliver, stepId, stepIndex, from, to,
  label, step, path, requiredFields, targetVersion, message, error }

// no qualified path / required field missing at source
{ type: 'unroutable', subscriberId, mustDeliver, acceptedVersions,
  requiredFields, missingSourceFields, message }

// subscriber handler threw
{ type: 'handler', subscriberId, mustDeliver, targetVersion, message, error }
```

A step that declares a field retained but whose output actually drops it is
treated as a stuck conversion step and reported the same way. Conversions must
be synchronous; returning a promise is reported as a stuck step.

### Must-deliver holds

If any branch whose contract has `mustDeliver: true` fails to route or fails
during conversion, the entire publication is held:

* no handler on any branch is invoked,
* `status` is `'pending'`,
* `heldBranches` lists every branch with `state: 'held' | 'failed'`,
* `pending.retryPublication` contains the original publication (same id, same
  version, same frozen payload).

All planning and adaptation happens before the first handler runs, so a hold
can never produce a partial side effect. After fixing the cause, the caller
republishes:

```js
const first = bus.publish(publication);
if (first.status === 'pending') {
  // ...fix the graph/target, then:
  const retry = bus.publish(first.pending.retryPublication);
}
```

Failures on branches **without** `mustDeliver` do not hold anything; the other
branches are delivered normally and `status` becomes `'partial'` or `'failed'`.

A handler that throws does **not** trigger a hold; handlers run only after the
hold decision has already been made, so a handler error is reported as a
`{ type: 'handler' }` failure while the remaining branches still receive their
messages.

### One graph per publication

`publish()` snapshots the graph and the subscriber list on entry. Registering or
unsubscribing subscriptions, or calling `updateGraph()`, while a publication is
being processed cannot change that publication's paths; it changes the next
one. This is covered by tests, including a handler that swaps the graph mid-flight.

---

## API

### `createBus(options?) → ContractBus`

Also exported as `new ContractBus(options)`.

| option | default | purpose |
| --- | --- | --- |
| `graph` | `{ steps: [] }` | the conversion graph |
| `now` | `() => Date.now()` | controllable clock; its value becomes `result.timestamp` |
| `clone` | `structuredClone` | payload isolation adapter; must return a fresh deep copy |
| `idFactory` | `(seq) => \`pub-${seq}\`` | publication id adapter |

All adapter functions are validated at construction. A custom `clone` that
returns its input instead of a copy would let conversions mutate the frozen
retry snapshot; supply a real deep copy.

### `bus.publish(publication) → result`

Throws `BusConfigError` for malformed arguments. Otherwise never throws: graph
mistakes, missing routes, conversion failures and handler failures are all
reported in `result.failures`.

### `bus.subscribe(contract) → { id, unsubscribe() }`

### `bus.updateGraph(graph) → serialisable graph description`

Replaces the graph atomically for future publications.

### `bus.describeGraph() → { nodes, steps }`

Frozen, serialisable snapshot; conversion functions are never exposed.

### `bus.listSubscriptions() → [{ id, accepts, requiredFields, mustDeliver }]`

### Pure helpers (also exported)

* `normalizeGraph(input)` — validated, frozen graph.
* `findBestPath(graph, { from, accepts, requiredFields, sourceFields })` —
  `{ ok: true, path }` or `{ ok: false, reason, missingSourceFields? }`.
* `compareKeys(a, b)` — the path ranking comparator.
* `BusConfigError` — configuration error type.

---

## Design notes

* **Costs are non-negative** by validation; combined with the tie-break tuple,
  Dijkstra termination and optimality are guaranteed. Zero-cost cycles are
  harmless and never win on tie-break because they add steps.
* **Payload isolation**: each branch adapts its own clone, so mutations inside
  one subscriber's conversions cannot be observed by another. Handlers receive
  the adapted payload (not a shared source object).
* **Declarations are verified**: `retains` is used for planning, but the actual
  conversion output is checked for each required field before delivery.
  A step that lies is reported, not silently accepted.
* **Synchronous planning, synchronous delivery**: one `publish()` call plans
  every branch, adapts every branch, decides whether to hold, and only then
  invokes handlers. No partial-commit window exists.

## Run

```bash
npm test      # node --test, real assertions, non-zero exit on failure
npm run demo  # a worked example
```

All test data is in-memory within this workspace; no network or external
services are used.
