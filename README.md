# Hybrid logical clock issuer (Node.js + TypeScript)

A durable, serialized hybrid logical clock for stamping coordination messages so
that their timestamps are comparable and strictly monotone — even across wall
clock rollbacks and process restarts.

Each timestamp is a pair `(physical, logical)`:

- `physical` — wall-clock milliseconds since the Unix epoch (a non-negative
  safe integer).
- `logical` — a counter constrained to a caller-supplied bit width
  (`0 … 2^logicalBits - 1`).

The caller supplies the wall clock, the logical bit width, and the maximum
accepted remote lead. The module never reads the system clock on its own.

## What is guaranteed

| Requirement | Where it is enforced |
| --- | --- |
| A local event's result is strictly greater than the previous result | `advanceLocal` (`src/hlc.ts`), re-checked in `HlcIssuer#commit` |
| A receive result is strictly greater than the remote value | `advanceReceive`, re-checked in `HlcIssuer#commit` |
| Physical = max(local wall, relevant known physical values) | `advanceLocal` / `advanceReceive` |
| Counter resets **only** when the wall strictly exceeds every known physical value | `advanceReceive` (local and receive share one rule) |
| Otherwise counter = (largest known logical at that physical) + 1 | `advanceReceive` |
| Remote lead checked **at enqueue**; over-limit is rejected with no clock change and no queue slot | `HlcIssuer.receive` |
| Overflow waits for the wall to genuinely advance — never wraps or invents a future | `LogicalOverflowError` + `#computeIssuance` poll loop |
| Issuance is serialized in registration order | single `#pump` loop |
| A local batch occupies one queue slot and commits its whole strictly increasing group in one durable write; cancellation or a write failure leaves no partial result | `HlcIssuer.issueLocalBatch` → `#computeBatch` / `#commitBatch` |
| A result is returned only after durable write; a write failure stops issuance | `#commit` → `#failWrite` |
| Restart continues strictly above every successful value | `normalizePersistedState` raises `clock` to the journal head |
| A queued/waiting request is cancellable; a request already persisting is kept | `#requestCancel` / `ticket.phase` |

The durable state is a snapshot: `clock` (last issued), `nextSeq`, and an
append-only `records` journal. Each record carries the timestamp, its fixed-width
interleaved encoding (`physical << logicalBits | logical`), the enqueue and issue
wall readings, the remote value (for receives), and — when the counter was
exhausted — the overflow wait's saturation point, start wall, and **resolution
wall** (the first reading that lifted it).

## Layout

```
src/
  hlc.ts        pure timestamp type, ordering, encoding, transitions
  state.ts      durable snapshot type + validation/recovery
  store.ts      ClockStore boundary; atomic file store, in-memory store
  issuer.ts     serial issuance engine, cancellation, overflow waits, commits
  errors.ts     typed errors with stable codes
  index.ts      public module entry
test/           node:test suites (unit, integration, scenario, fuzz)
examples/
  scenario.ts   runnable end-to-end demo of the required scenario
```

## Usage

```ts
import { HlcIssuer, FileClockStore } from './src/index.ts';

const store = new FileClockStore({ directory: './.data' });

const issuer = await HlcIssuer.open({
  store,
  policy: { logicalBits: 8, maxRemoteLeadMs: 250 },
  wallClock: () => Date.now(),          // caller-supplied wall clock
  hooks: {
    onOverflowWaitStart: (w) => { /* w.atPhysical, w.startedAtWall */ },
    onOverflowWaitEnd: (w, outcome) => { /* w.resolvedAtWall, outcome */ },
  },
});

// Local event — resolves only after the snapshot is durable.
const local = await issuer.issueLocal();

// A group of coordination messages: one queue slot, one durable write, and an
// array of strictly increasing timestamps. If the logical counter is exhausted
// partway through, the whole group parks until the wall advances, exactly like
// a single request. Cancellation (or a failed write) before the write leaves
// the durable state untouched — no member of the group is ever partially
// visible, and later issuance continues from the last confirmed snapshot.
const group = await issuer.issueLocalBatch(10);

// Receive event — screened against maxRemoteLeadMs at enqueue; the returned
// timestamp is strictly greater than the remote.
const received = await issuer.receive({ physical: remotePhysical, logical: remoteLogical });

// Cancel a queued or waiting request (before persistence begins).
const controller = new AbortController();
const pending = issuer.issueLocalBatch(4, { signal: controller.signal });
controller.abort();  // rejects with code 'CANCELLED'; nothing was persisted
```

Exchange fields between nodes: `timestamp` (or `interleaved`, the
`physical << bits | logical` decimal string) and, on the receiving side, feed the
sender's `timestamp` to `issuer.receive(...)`.

### Error codes

`CANCELLED`, `REMOTE_LEAD_EXCEEDED`, `INVALID_TIMESTAMP`, `INVALID_POLICY`,
`INVALID_CLOCK_STATE`, `INVALID_WALL_CLOCK`, `CLOCK_WRITE_FAILED`,
`ISSUER_STOPPED`. After a `CLOCK_WRITE_FAILED` the issuer is permanently
stopped; reopening from the (unchanged) snapshot resumes safely.

## Run it

Requires Node.js ≥ 22.6 (runs TypeScript directly via type stripping — no
compiler or install step).

```sh
npm test      # full suite: unit + integration + required scenario + fuzz
npm run demo  # end-to-end demo against a real temp-directory file store
```

`npm test` asserts real behavior and exits non-zero on any failure. Tests use
synthetic local data and caller adapters only — no external services. All
temporary data lives under the OS temp directory (or the in-memory store) and is
removed after each test.

## Required scenario

`test/scenario.test.ts` (and `examples/scenario.ts`) execute the brief's
acceptance sequence against a 2-bit counter:

1. Fill the counter at one physical value.
2. Roll the wall clock back.
3. Receive a *critical* remote sitting exactly at the accepted lead limit — it
   is accepted and strictly exceeded.
4. Reject a remote 1 ms past the limit — the clock is unchanged.
5. Park a local event on overflow and cancel it — nothing is persisted.
6. Advance the wall clock; the counter resets; a later wait lifts exactly when
   the wall passes the saturated physical, and that lift instant is recorded.
7. Restart behind the wall clock and confirm the next value is strictly greater
   than every prior value, with no duplicated timestamps.
