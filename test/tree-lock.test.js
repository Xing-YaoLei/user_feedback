import test from 'node:test';
import assert from 'node:assert/strict';
import { TreeLock, Mode, LockCancelledError } from '../index.js';
import { FakeClock, flushMicrotasks } from './helpers.js';

test('shared requests on overlapping paths are granted concurrently', async () => {
  const lock = new TreeLock();
  const readParent = await lock.read('/a');
  const readChild = await lock.read('/a/b');
  const readSibling = await lock.read('/x');

  assert.equal(readParent.mode, Mode.Shared);
  assert.equal(readChild.mode, Mode.Shared);
  assert.equal(lock.holderCount, 3);

  readParent.release();
  readChild.release();
  readSibling.release();
  assert.equal(lock.holderCount, 0);
  await lock.whenIdle();
});

test('maintenance waits for an existing shared reader in its scope', async () => {
  const lock = new TreeLock();
  const reader = await lock.read('/a/b');

  let granted = false;
  const maintenance = lock.maintain('/a').then((credential) => {
    granted = true;
    return credential;
  });

  // Not granted synchronously: the reader still holds /a/b.
  assert.equal(granted, false);
  assert.equal(lock.pendingCount, 1);
  assert.deepEqual(lock.state().pending, [
    { id: 2, path: '/a', mode: 'maintenance' },
  ]);

  reader.release();
  const credential = await maintenance;
  assert.equal(credential.mode, Mode.Maintenance);
  assert.equal(credential.path, '/a');
  credential.release();
  await lock.whenIdle();
});

test('a waiting maintenance request blocks new overlapping readers', async () => {
  const lock = new TreeLock();
  const reader = await lock.read('/a/b');

  const maintenancePromise = lock.maintain('/a');
  // A new reader inside the pending maintenance scope must queue.
  const childPromise = lock.read('/a/b/c');
  const ancestorPromise = lock.read('/a');

  // Independent branch is still granted immediately.
  const sibling = await lock.read('/x');
  assert.equal(sibling.mode, Mode.Shared);
  assert.equal(lock.pendingCount, 3, 'maintenance + two overlapping reads');

  const order = lock.journal().map((entry) => `${entry.event}:${entry.path}`);
  assert.deepEqual(order, [
    'enqueue:/a/b',
    'grant:/a/b',
    'enqueue:/a',
    'enqueue:/a/b/c',
    'enqueue:/a',
    'enqueue:/x',
    'grant:/x',
  ]);

  reader.release();
  const maintenance = await maintenancePromise;
  assert.equal(maintenance.path, '/a');

  // The queued readers are still blocked behind the maintenance holder.
  await flushMicrotasks();
  assert.equal(lock.holderCount, 2, 'maintenance plus the /x reader');
  assert.equal(lock.pendingCount, 2);

  maintenance.release();
  const [child, ancestor] = await Promise.all([childPromise, ancestorPromise]);
  assert.equal(child.path, '/a/b/c');
  assert.equal(ancestor.path, '/a');
  child.release();
  ancestor.release();
  sibling.release();
  await lock.whenIdle();
});

test('a reader queued after a maintenance request cannot jump the line', async () => {
  const lock = new TreeLock();
  const reader = await lock.read('/a/b');

  // The maintenance is submitted first and parks behind the existing reader.
  const maintenance = lock.maintain('/a');
  // Only afterwards does the overlapping reader arrive.
  const waitingReader = lock.read('/a/b/c');

  assert.deepEqual(lock.state().pending, [
    { id: 2, path: '/a', mode: 'maintenance' },
    { id: 3, path: '/a/b/c', mode: 'shared' },
  ]);

  reader.release();
  const credential = await maintenance;
  assert.equal(credential.mode, Mode.Maintenance);

  await flushMicrotasks();
  assert.equal(lock.holderCount, 1, 'only maintenance is held');
  assert.deepEqual(lock.state().pending, [
    { id: 3, path: '/a/b/c', mode: 'shared' },
  ]);

  credential.release();
  const laterReader = await waitingReader;
  assert.equal(laterReader.path, '/a/b/c');
  laterReader.release();
  await lock.whenIdle();
});

test('sibling subtrees progress independently while maintenance waits', async () => {
  const lock = new TreeLock();
  const leftReader = await lock.read('/left/data');

  const events = [];
  const maintenance = lock.maintain('/left').then((credential) => {
    events.push('maintenance-granted');
    return credential;
  });

  // The right subtree is an independent branch: it must not wait.
  const rightOne = await lock.read('/right/data');
  const rightTwo = await lock.read('/right/other');
  assert.equal(rightOne.path, '/right/data');
  assert.equal(rightTwo.path, '/right/other');
  assert.equal(events.length, 0);

  leftReader.release();
  const credential = await maintenance;
  assert.equal(events.length, 1);
  credential.release();
  rightOne.release();
  rightTwo.release();
  await lock.whenIdle();
});

test('a maintenance request conflicts with an ancestor read', async () => {
  const lock = new TreeLock();
  const ancestor = await lock.read('/a');
  const maintenance = lock.maintain('/a/b');

  assert.equal(lock.pendingCount, 1);
  ancestor.release();
  const credential = await maintenance;
  credential.release();
  await lock.whenIdle();
});

test('a maintenance request conflicts with a descendant read', async () => {
  const lock = new TreeLock();
  const descendant = await lock.read('/a/b/c');
  const maintenance = lock.maintain('/a');

  assert.equal(lock.pendingCount, 1);
  descendant.release();
  const credential = await maintenance;
  credential.release();
  await lock.whenIdle();
});

test('non-overlapping maintenance requests are granted independently', async () => {
  const lock = new TreeLock();
  const left = await lock.maintain('/left');
  const right = await lock.maintain('/right');
  assert.equal(lock.holderCount, 2);

  // A read on a third branch can also proceed.
  const third = await lock.read('/third');
  assert.equal(lock.holderCount, 3);

  left.release();
  right.release();
  third.release();
  await lock.whenIdle();
});

test('an independent maintenance is granted while another one waits', async () => {
  const lock = new TreeLock();
  const leftReader = await lock.read('/left/data');
  const leftMaintenance = lock.maintain('/left');

  // Submitted after the parked left maintenance, but on a sibling branch.
  const rightMaintenance = await lock.maintain('/right');
  assert.equal(rightMaintenance.path, '/right');
  assert.equal(lock.pendingCount, 1, 'only /left maintenance waits');
  assert.equal(lock.holderCount, 2, 'left reader + right maintenance');

  leftReader.release();
  const leftCredential = await leftMaintenance;
  assert.equal(leftCredential.path, '/left');
  assert.equal(lock.holderCount, 2);

  leftCredential.release();
  rightMaintenance.release();
  await lock.whenIdle();
});

test('acquire defaults to shared and accepts an explicit mode', async () => {
  const lock = new TreeLock();
  const shared = await lock.acquire('/a');
  assert.equal(shared.mode, Mode.Shared);

  const maintenance = lock.acquire('/a', { mode: Mode.Maintenance });
  assert.equal(lock.pendingCount, 1);
  shared.release();

  const credential = await maintenance;
  assert.equal(credential.mode, Mode.Maintenance);
  credential.release();
  await lock.whenIdle();
});

test('overlapping maintenance requests are serialized in arrival order', async () => {
  const lock = new TreeLock();
  const first = await lock.maintain('/a');

  const secondPromise = lock.maintain('/a');
  const thirdPromise = lock.maintain('/a/b');

  assert.equal(lock.pendingCount, 2);

  first.release();
  const second = await secondPromise;
  assert.equal(second.id, 2);

  // Third remains pending even though second now holds /a.
  assert.equal(lock.pendingCount, 1);
  assert.deepEqual(lock.state().holders, [
    { id: 2, path: '/a', mode: 'maintenance' },
  ]);

  second.release();
  const third = await thirdPromise;
  assert.equal(third.id, 3);
  third.release();
  await lock.whenIdle();
});

test('idempotent release and whenIdle', async () => {
  const lock = new TreeLock();
  const credential = await lock.read('/a');
  assert.equal(credential.release(), true);
  assert.equal(credential.released, true);
  assert.equal(credential.release(), false);
  await lock.whenIdle();
});

test('release rejects credentials from another lock', async () => {
  const first = new TreeLock();
  const second = new TreeLock();
  const credential = await first.read('/a');
  assert.throws(() => second.release(credential), TypeError);
  credential.release();
});

test('acquire validates mode and path', () => {
  const lock = new TreeLock();
  assert.throws(() => lock.acquire('/a', { mode: 'exclusive' }), TypeError);
  assert.throws(() => lock.acquire(''), TypeError);
  assert.throws(() => lock.acquire('/a', { timeout: -1 }), TypeError);
  assert.throws(() => lock.acquire('/a', { signal: {} }), TypeError);
});

test('cancelling a waiting request by abort leaves the lock usable', async () => {
  const lock = new TreeLock();
  const reader = await lock.read('/a');
  const controller = new AbortController();

  const request = lock.maintain('/a', { signal: controller.signal });
  controller.abort('user-cancelled');

  await assert.rejects(request, (error) => {
    assert.equal(error instanceof LockCancelledError, true);
    assert.equal(error.code, 'LOCK_CANCELLED');
    assert.equal(error.path, '/a');
    assert.equal(error.mode, Mode.Maintenance);
    assert.equal(error.reason, 'user-cancelled');
    return true;
  });

  assert.equal(lock.pendingCount, 0);

  reader.release();
  const next = await lock.maintain('/a');
  assert.equal(next.path, '/a');
  next.release();
  await lock.whenIdle();
});

test('aborting after grant never revokes the credential', async () => {
  const lock = new TreeLock();
  const controller = new AbortController();
  const credential = await lock.read('/a/b', { signal: controller.signal });

  controller.abort('too late');

  assert.equal(credential.released, false);
  assert.equal(lock.holderCount, 1);
  assert.equal(lock.pendingCount, 0);

  // A maintenance on the same path still has to wait for the shared
  // credential: cancelling the signal did not give it away.
  const maintenance = lock.maintain('/a/b');
  assert.equal(lock.pendingCount, 1);

  credential.release();
  const maintenanceCredential = await maintenance;
  assert.equal(maintenanceCredential.path, '/a/b');
  assert.equal(lock.holderCount, 1);

  maintenanceCredential.release();
  await lock.whenIdle();
});

test('an already-aborted signal rejects without joining the queue', async () => {
  const lock = new TreeLock();
  const controller = new AbortController();
  controller.abort();

  const request = lock.read('/a', { signal: controller.signal });
  await assert.rejects(request, LockCancelledError);
  assert.equal(lock.pendingCount, 0);
  assert.equal(lock.holderCount, 0);
});

test('timeouts fire only through the injected clock', async () => {
  const clock = new FakeClock();
  const lock = new TreeLock({
    setTimeout: clock.setTimeout.bind(clock),
    clearTimeout: clock.clearTimeout.bind(clock),
  });

  const reader = await lock.read('/a');
  const timedOut = lock.maintain('/a', { timeout: 50 });

  clock.advance(49);
  assert.equal(lock.pendingCount, 1);

  clock.advance(1);
  await assert.rejects(timedOut, (error) => {
    assert.equal(error.code, 'LOCK_CANCELLED');
    assert.equal(error.reason, 'timeout');
    return true;
  });
  assert.equal(lock.pendingCount, 0);

  reader.release();
  await lock.whenIdle();
});

test('a granted request clears its pending timer', async () => {
  const clock = new FakeClock();
  const lock = new TreeLock({
    setTimeout: clock.setTimeout.bind(clock),
    clearTimeout: clock.clearTimeout.bind(clock),
  });

  const credential = await lock.read('/a', { timeout: 10 });
  assert.equal(clock.timerCount, 0, 'timer cancelled on grant');

  clock.advance(100);
  assert.equal(credential.released, false);
  assert.equal(lock.holderCount, 1);

  credential.release();
  await lock.whenIdle();
});

test('cancelling a request behind a maintenance barrier lets later independent work run', async () => {
  const lock = new TreeLock();
  const reader = await lock.read('/left/data');
  const controller = new AbortController();

  const maintenance = lock.maintain('/left');
  const queuedReader = lock.read(
    '/left/data',
    { signal: controller.signal },
  );

  controller.abort();
  await assert.rejects(queuedReader, LockCancelledError);
  assert.equal(lock.pendingCount, 1, 'only maintenance waits');

  reader.release();
  const credential = await maintenance;
  credential.release();
  await lock.whenIdle();
});

test('cancelling the blocking request lets the queued request be granted', async () => {
  const lock = new TreeLock();
  const reader = await lock.read('/a');
  const controller = new AbortController();

  const maintenance = lock.maintain('/a', { signal: controller.signal });
  const queued = lock.read('/a/b');

  controller.abort();
  await assert.rejects(maintenance, LockCancelledError);

  // The previously blocked reader is promoted once the barrier is gone.
  const credential = await queued;
  assert.equal(credential.path, '/a/b');
  credential.release();
  reader.release();
  await lock.whenIdle();
});

test('interleaved cancel, release and submit keep scopes intact', async () => {
  const lock = new TreeLock();

  // Interleave operations on the same lock in an arbitrary order.
  const a = await lock.read('/a');
  const pendingMaintenanceController = new AbortController();
  const pendingMaintenance = lock.maintain('/a/b', {
    signal: pendingMaintenanceController.signal,
  });
  const queuedRead = lock.read('/a/b/c');
  const siblingRead = await lock.read('/z');

  // Cancel the parked maintenance. With no maintenance barrier left, the
  // queued shared reader is compatible with the shared /a credential and is
  // granted immediately.
  pendingMaintenanceController.abort();
  await assert.rejects(pendingMaintenance, LockCancelledError);
  assert.equal(lock.pendingCount, 0, 'no request is left waiting');

  const promoted = await queuedRead;
  assert.equal(promoted.path, '/a/b/c');
  assert.equal(lock.holderCount, 3); // a, promoted, siblingRead

  // A new maintenance on an independent branch is granted straight away.
  const independent = await lock.maintain('/w/y');
  assert.equal(independent.path, '/w/y');
  assert.equal(lock.holderCount, 4); // a, promoted, siblingRead, independent

  a.release();
  siblingRead.release();
  promoted.release();
  independent.release();
  await lock.whenIdle();
});

test('journal records grants and is bounded by journalLimit', async () => {
  const lock = new TreeLock({ journalLimit: 6 });
  const a = await lock.read('/a');
  const b = await lock.read('/b');
  a.release();
  b.release();

  assert.deepEqual(
    lock.journal().map((entry) => `${entry.event}:${entry.path}`),
    [
      'enqueue:/a',
      'grant:/a',
      'enqueue:/b',
      'grant:/b',
      'release:/a',
      'release:/b',
    ],
  );

  const bounded = new TreeLock({ journalLimit: 3 });
  const first = await bounded.read('/m');
  first.release();
  assert.deepEqual(
    bounded.journal().map((entry) => entry.event),
    ['enqueue', 'grant', 'release'],
  );

  const silent = new TreeLock({ journalLimit: 0 });
  const credential = await silent.read('/m');
  credential.release();
  assert.deepEqual(silent.journal(), []);
});
