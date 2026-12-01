# tree-resource-lock

Shared access and exclusive subtree maintenance over a segmented logical
resource tree, for Node.js. No dependencies; Node.js 20 or newer.

- **Shared access** (`lock.read(path)`) may be held concurrently by any
  number of callers, including callers whose paths overlap.
- **Maintenance** (`lock.maintain(path)`) is exclusive over the path *and
  its whole subtree*.
- Paths are compared **segment by segment**: `/a/b` is an ancestor of
  `/a/b/c`, but `/a/b` and `/a/bc` are unrelated.
- A maintenance request waiting for existing readers **blocks new readers
  that overlap it**, while unrelated branches keep flowing. A steady stream
  of readers can therefore not starve maintenance.
- Requests are granted **in submission order** whenever their scopes
  conflict. Credentials that were already granted stay valid, whatever
  happens to later submissions.
- Waiting can be aborted (`AbortSignal`) or time-limited (`timeout`).
  Cancellation never revokes a credential that has already been granted.

## Install and test

```sh
npm install   # nothing to fetch; the package has no dependencies
npm test      # Node.js built-in test runner, real assertions, non-zero exit on failure
```

## Quick start

```js
import { TreeLock } from 'tree-resource-lock';

const lock = new TreeLock();

// Two sibling subtrees. The maintenance request only blocks `/left`.
const reader = await lock.read('/left/data');   // shared, granted
const maintenance = lock.maintain('/left');     // parks behind `reader`

const right = await lock.read('/right/data');   // sibling: granted immediately

reader.release();                               // maintenance is granted
const maintenanceCredential = await maintenance;

const queued = lock.read('/left/other');        // queues behind maintenance
maintenanceCredential.release();
const credential = await queued;                // granted

credential.release();
right.release();
await lock.whenIdle();
```

Runnable demos:

```sh
node examples/two-subtrees.mjs      # narrative walkthrough with output
node examples/check-siblings.mjs    # same scenario as an assertion check
```

## API

### `new TreeLock(options?)`

| option | meaning |
| --- | --- |
| `setTimeout(callback, ms)` | Timer adapter for `timeout`. Defaults to the global timer. Inject a fake clock to make timeouts deterministic. |
| `clearTimeout(handle)` | Matching timer-removal adapter. |
| `journalLimit` | Maximum number of entries kept by `journal()` (default `10_000`). `0` disables the journal. |

### `lock.read(path, options?) → Promise<LockCredential>`

Request shared access. Resolves once granted. Rejects with
`LockCancelledError` if `options.signal` aborts or `options.timeout` expires
while the request is still waiting.

### `lock.maintain(path, options?) → Promise<LockCredential>`

Request exclusive maintenance access to `path` and its subtree. Same options
and resolution rules as `read()`.

### `lock.acquire(path, options?) → Promise<LockCredential>`

Unified form: `options.mode` is `'shared'` (the default) or `'maintenance'`.

Request options:

| option | meaning |
| --- | --- |
| `mode` | `'shared'` or `'maintenance'` (`acquire` only). |
| `signal` | An `AbortSignal`. Aborting a waiting request rejects it; aborting after grant has no effect. |
| `timeout` | Milliseconds to wait, measured with the injected timers. |

Paths may be given as `'/a/b'`, `'a/b'` or `['a', 'b']`; `'/'` (or `[]`) is
the root, which overlaps everything.

### `credential`

| member | meaning |
| --- | --- |
| `id` | Unique, monotonically increasing request id. |
| `path` | Canonical path string, e.g. `'/a/b'`. |
| `mode` | `'shared'` or `'maintenance'`. |
| `segments` | Frozen, normalized segment array. |
| `release()` | Releases the credential; returns `true` the first time, `false` afterwards. |
| `released` | Whether it has been released. |

### `lock.release(credential) → boolean`

Same as `credential.release()`; convenient when credentials are passed around.
Throws `TypeError` for a credential that belongs to another lock.

### `lock.state() → { pending, holders }`

Snapshot of the queue and the held credentials, each entry as
`{ id, path, mode }`. Pending entries are in submission order.

### `lock.journal() → Array<{ id, seq, event, path, mode, reason? }>`

Deterministic record of `enqueue`, `grant`, `cancel` and `release` events,
oldest first. This is what makes grant-order comparisons exact in tests.

### `lock.whenIdle() → Promise<void>`

Resolves when the queue is empty and no credentials are held.

### `LockCancelledError`

`err.code === 'LOCK_CANCELLED'`, plus `path`, `mode` and `reason` (the abort
reason, or `'timeout'`).

### Path helpers

- `normalizePath(path)` → frozen segment array.
- `pathToString(path)` → canonical string.
- `pathsOverlap(a, b)` → `true` when one path is an ancestor of, or equal to,
  the other.
- `segmentsOverlap(a, b)` → same test on normalized segment arrays.

TypeScript declarations are in `index.d.ts`.

## Semantics in detail

Requests are decided synchronously, in submission order, whenever a request
arrives or a credential is released. The queue is scanned once, in arrival
order:

1. A request conflicts with a **held** credential when their paths overlap
   and at least one of them is maintenance.
2. A request also waits when
   - it is shared and an **earlier pending** overlapping maintenance request
     is still waiting (writer preference — new readers cannot slip past a
     waiting maintenance), or
   - it is maintenance and **any earlier pending** overlapping request is
     still waiting (FIFO within the conflicting scope).
3. Requests that conflict with neither are granted immediately. Independent
   branches therefore keep making progress while maintenance waits elsewhere.

Consequences:

- Two maintenance requests on non-overlapping paths run concurrently.
- An ancestor reader blocks maintenance of its descendant, and a descendant
  reader blocks maintenance of its ancestor: both touch the maintained
  subtree.
- Cancelling a pending request removes its barrier and re-evaluates the
  queue, promoting whatever can now proceed. It never touches a granted
  credential.
- `release()` is idempotent and cannot be confused with cancellation: a
  credential released once frees its scope exactly once.

## Determinism

All grant decisions happen on the synchronous submit/release path, so the
queue is fully deterministic under sequential test control. Time is injected
through `setTimeout`/`clearTimeout`, and `test/helpers.js` provides a
`FakeClock` with virtual time. The randomized interleaving test uses a seeded
LCG — no wall-clock time, no network and no files outside this workspace are
touched.

## Tests

```sh
npm test
```

39 tests using `node:test` and `node:assert/strict`:

- `test/path.test.js` — segmentation and overlap rules.
- `test/tree-lock.test.js` — one behaviour per test: waiting, writer
  preference, sibling progress, cancellation, timeouts, idempotent release,
  journal bounds.
- `test/siblings.test.js` — the two-sibling-subtree reproduction: `/left`
  waits for maintenance while `/right` streams, then the grant order inside
  `/left` is compared with submission order.
- `test/interleaving.test.js` — scripted cancel/release/submit interleavings
  plus seeded randomized interleavings (four seeds) that assert after every
  step: no two conflicting credentials are live, conflicting grants follow
  submission order, and cancellation never revokes a grant.

## Layout

```
index.js            public entry point
index.d.ts          TypeScript declarations
src/path.js         segment normalization and overlap
src/errors.js       LockCancelledError
src/tree-lock.js    TreeLock, LockCredential, Mode
test/               node:test suites and the fake clock helper
examples/           runnable demonstrations
```
