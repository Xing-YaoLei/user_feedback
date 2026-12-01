import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TreeLock,
  LockCancelledError,
  pathsOverlap,
  Mode,
} from '../index.js';
import { FakeClock, flushMicrotasks } from './helpers.js';

/** Deterministic linear congruential generator; no wall-clock randomness. */
function makeRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

const PATHS = ['/', '/a', '/a/b', '/a/c', '/a/b/d', '/b', '/b/c', '/b/c/d'];

/**
 * A deterministic, seeded interleaving of submits, releases, aborts and
 * clock advances. After every step the lock must keep these invariants:
 *
 * 1. No two live credentials conflict: shared credentials may overlap
 *    freely, but a maintenance credential never overlaps any other
 *    credential.
 * 2. Conflicting grants follow submission order: if two granted requests
 *    overlap and at least one is maintenance, the earlier submitted
 *    request is granted first.
 * 3. Cancellation only rejects a request; it never revokes a granted
 *    credential, and releasing everything drains the queue.
 */
async function runInterleaving(seed, steps) {
  const random = makeRandom(seed);
  const clock = new FakeClock();
  const lock = new TreeLock({
    setTimeout: clock.setTimeout.bind(clock),
    clearTimeout: clock.clearTimeout.bind(clock),
  });

  /** @type {Array<any>} */
  const held = [];
  /** @type {Array<any>} */
  const requests = [];
  let grantCounter = 0;

  const pick = (list) => list[Math.floor(random() * list.length)];

  const submit = () => {
    const path = pick(PATHS);
    const mode = random() < 0.4 ? Mode.Maintenance : Mode.Shared;
    const controller = random() < 0.5 ? new AbortController() : null;
    const timeout =
      random() < 0.25 ? Math.floor(random() * 20) : undefined;

    const options = {};
    if (controller !== null) {
      options.signal = controller.signal;
    }
    if (timeout !== undefined) {
      options.timeout = timeout;
    }

    const promise =
      mode === Mode.Maintenance
        ? lock.maintain(path, options)
        : lock.read(path, options);

    const request = {
      controller,
      mode,
      path,
      grant: null,
      rejected: null,
      settled: false,
    };

    request.done = promise.then(
      (credential) => {
        request.grant = {
          seq: credential.id,
          path: credential.path,
          mode: credential.mode,
          order: grantCounter,
        };
        grantCounter += 1;
        request.settled = true;
        held.push(credential);
      },
      (error) => {
        request.rejected = error;
        request.settled = true;
      },
    );

    requests.push(request);
  };

  const checkHolders = () => {
    const live = lock.state().holders;
    for (let i = 0; i < live.length; i += 1) {
      for (let j = i + 1; j < live.length; j += 1) {
        const a = live[i];
        const b = live[j];
        if (!pathsOverlap(a.path, b.path)) {
          continue;
        }
        assert.equal(
          a.mode === Mode.Maintenance || b.mode === Mode.Maintenance,
          false,
          `conflicting holders ${a.id} and ${b.id} are both live`,
        );
      }
    }
  };

  for (let step = 0; step < steps; step += 1) {
    const roll = random();

    if (roll < 0.5) {
      submit();
    } else if (roll < 0.78) {
      if (held.length > 0) {
        const index = Math.floor(random() * held.length);
        const credential = held[index];
        assert.equal(credential.release(), true);
        held.splice(index, 1);
      }
    } else if (roll < 0.9) {
      const candidates = requests.filter(
        (request) => request.controller !== null && !request.settled,
      );
      if (candidates.length > 0) {
        pick(candidates).controller.abort('random-abort');
      }
    } else {
      clock.advance(1 + Math.floor(random() * 10));
    }

    await flushMicrotasks();
    checkHolders();

    // Every rejection must be a cancellation, never a scope violation.
    for (const request of requests) {
      if (request.rejected !== null) {
        assert.equal(request.rejected instanceof LockCancelledError, true);
      }
    }
  }

  // Invariant 2: granted overlapping requests (with a maintenance involved)
  // are granted exactly in submission order.
  const granted = requests.filter((request) => request.grant !== null);
  for (const earlier of granted) {
    for (const later of granted) {
      if (earlier.grant.seq >= later.grant.seq) {
        continue;
      }
      if (
        !pathsOverlap(earlier.grant.path, later.grant.path) ||
        (earlier.grant.mode !== Mode.Maintenance &&
          later.grant.mode !== Mode.Maintenance)
      ) {
        continue;
      }
      assert.ok(
        earlier.grant.order < later.grant.order,
        `seed ${seed}: request ${earlier.grant.seq} ` +
          `(${earlier.grant.path}) was granted after later request ` +
          `${later.grant.seq} (${later.grant.path})`,
      );
    }
  }

  // Invariant 3: drain by releasing everything and flushing timers.
  for (let round = 0; round < 100; round += 1) {
    clock.advance(1000);
    await flushMicrotasks();
    while (held.length > 0) {
      const credential = held.pop();
      assert.equal(credential.release(), true);
      await flushMicrotasks();
    }
    if (lock.pendingCount === 0 && lock.holderCount === 0) {
      break;
    }
  }

  assert.equal(lock.pendingCount, 0, `seed ${seed}: queue drained`);
  assert.equal(lock.holderCount, 0, `seed ${seed}: no credentials left`);
  await lock.whenIdle();
}

for (const [seed, steps] of [
  [0xc0ffee, 400],
  [0xdeadbeef, 400],
  [0x12345678, 300],
  [1, 300],
]) {
  test(`randomized interleavings preserve scopes and order (seed ${seed})`, async () => {
    await runInterleaving(seed, steps);
  });
}

test('interleaved cancel, release and submit keep each scope effective', async () => {
  const lock = new TreeLock();
  const events = [];
  const record = (credential) => {
    events.push(`grant ${credential.id} ${credential.mode} ${credential.path}`);
    return credential;
  };

  // 1: a shared reader deep inside /a.
  const r1 = record(await lock.read('/a/b'));
  // 2: maintenance of the whole /a subtree parks behind r1.
  const m1 = lock.maintain('/a');
  // 3: a reader submitted later overlaps m1 and therefore queues behind it.
  const r2 = lock.read('/a/c');
  // 4: a sibling subtree is independent and is granted immediately.
  const x1 = record(await lock.read('/x'));
  // 5: a maintenance request that gets cancelled while waiting.
  const controller = new AbortController();
  const doomed = lock.maintain('/a', { signal: controller.signal });

  controller.abort();
  await assert.rejects(doomed, LockCancelledError);
  assert.equal(lock.pendingCount, 2, 'm1 and r2 still wait');

  // Releasing the deep reader lets the parked maintenance in, but not r2.
  r1.release();
  const m1Credential = record(await m1);
  await flushMicrotasks();
  assert.equal(lock.pendingCount, 1, 'r2 waits behind m1');
  assert.equal(lock.holderCount, 2, 'm1 (maintenance) + x1 (shared /x)');

  // While m1 is live, both a descendant read and an ancestor read must wait.
  const descendant = lock.read('/a/c');
  const ancestor = lock.read('/');
  await flushMicrotasks();
  assert.equal(lock.pendingCount, 3, 'r2, descendant and ancestor queued');

  // Releasing the independent sibling does not affect the /a subtree.
  x1.release();

  m1Credential.release();
  const [r2Credential, descendantCredential, ancestorCredential] =
    await Promise.all([r2, descendant, ancestor]);

  // Queued requests inside /a are granted in submission order: r2 (3),
  // descendant (6), ancestor (7). The cancelled request (5) never granted.
  assert.deepEqual(
    [r2Credential.id, descendantCredential.id, ancestorCredential.id],
    [3, 6, 7],
  );
  assert.deepEqual(
    events.filter((event) => event.includes('maintenance')),
    ['grant 2 maintenance /a'],
  );

  r2Credential.release();
  descendantCredential.release();
  ancestorCredential.release();
  await lock.whenIdle();
});

test('a scope stays effective after its request is aborted post-grant', async () => {
  const lock = new TreeLock();
  const controller = new AbortController();
  const shared = await lock.read('/a/b', { signal: controller.signal });

  controller.abort('after-grant');
  await flushMicrotasks();

  // The credential survives; a maintenance request still has to wait.
  assert.equal(shared.released, false);
  const maintenance = lock.maintain('/a');
  assert.equal(lock.pendingCount, 1);

  // A new reader on an independent branch is unaffected.
  const independent = await lock.read('/b/c');
  assert.equal(independent.id, 3);

  shared.release();
  const maintenanceCredential = await maintenance;
  assert.equal(maintenanceCredential.id, 2);

  // An ancestor request now waits on the live maintenance credential.
  const ancestor = lock.read('/');
  assert.equal(lock.pendingCount, 1);

  maintenanceCredential.release();
  const ancestorCredential = await ancestor;
  assert.equal(ancestorCredential.path, '/');

  ancestorCredential.release();
  independent.release();
  await lock.whenIdle();
});
