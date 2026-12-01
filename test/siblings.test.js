import test from 'node:test';
import assert from 'node:assert/strict';
import { TreeLock, LockCancelledError } from '../index.js';

/**
 * Sibling-subtree scenario: `/left` waits for maintenance while `/right`
 * keeps being accessed. The grant order within `/left` is compared with
 * the submission order to prove that writers do not starve and that
 * readers queued behind the writer keep FIFO order among themselves.
 */
test('left subtree waits for maintenance while right subtree streams', async () => {
  const lock = new TreeLock();

  const grants = [];
  const track = (label, promise) =>
    promise.then((credential) => {
      grants.push({ label, id: credential.id, path: credential.path });
      return credential;
    });

  // An existing reader in the left subtree makes the maintenance request wait.
  const leftReader = await track('left-read-0', lock.read('/left/item'));

  const maintenance = track('left-maintenance', lock.maintain('/left'));
  // Readers submitted after the maintenance request: they overlap it and
  // must queue behind it.
  const leftReadOne = track('left-read-1', lock.read('/left/item'));
  const leftReadTwo = track('left-read-2', lock.read('/left/other'));

  // The right subtree is independent: continuous access proceeds.
  const rightA = await track('right-read-a', lock.read('/right/item'));
  const rightB = await track('right-read-b', lock.read('/right/other'));
  const rightC = await track('right-read-c', lock.read('/right/deep/leaf'));

  assert.equal(lock.pendingCount, 3, 'maintenance + two queued left readers');
  assert.equal(lock.holderCount, 4, 'left reader + three right readers');
  assert.deepEqual(
    grants.map((grant) => grant.label),
    ['left-read-0', 'right-read-a', 'right-read-b', 'right-read-c'],
    'right subtree never blocked by left maintenance',
  );

  leftReader.release();
  const maintenanceCredential = await maintenance;
  assert.equal(maintenanceCredential.path, '/left');

  // While the maintenance holds /left, its queued readers stay queued even
  // though the right subtree keeps working.
  const rightD = await track('right-read-d', lock.read('/right/item'));
  assert.equal(lock.pendingCount, 2);

  maintenanceCredential.release();
  const leftOne = await leftReadOne;
  const leftTwo = await leftReadTwo;

  // Same-subtree grant order: the original reader, then the maintenance,
  // then the two queued readers in submission order.
  const leftGrants = grants
    .filter((grant) => grant.path.startsWith('/left'))
    .map((grant) => grant.label);
  assert.deepEqual(leftGrants, [
    'left-read-0',
    'left-maintenance',
    'left-read-1',
    'left-read-2',
  ]);

  leftOne.release();
  leftTwo.release();
  rightA.release();
  rightB.release();
  rightC.release();
  rightD.release();
  await lock.whenIdle();
});

/**
 * The same comparison driven purely by ids: every request inside the
 * maintained subtree is granted in increasing submission order, while
 * requests in the sibling subtree are granted as soon as they arrive.
 */
test('grant order within the maintained subtree is submission order', async () => {
  const lock = new TreeLock();
  const initial = await lock.read('/left/x');

  const maintenance = lock.maintain('/left');
  const queuedA = lock.read('/left/x');
  const queuedB = lock.read('/left/y');
  // A second, overlapping maintenance: it may not overtake the readers that
  // were already queued behind the first one.
  const queuedC = lock.maintain('/left');

  const sibling1 = await lock.read('/right/x');
  const sibling2 = await lock.read('/right/y');

  assert.equal(sibling1.id, 6);
  assert.equal(sibling2.id, 7);
  assert.equal(lock.pendingCount, 4);

  initial.release();
  const maintenanceCredential = await maintenance;
  assert.equal(maintenanceCredential.id, 2);
  assert.equal(lock.pendingCount, 3);

  maintenanceCredential.release();
  const a = await queuedA;
  const b = await queuedB;
  assert.deepEqual([a.id, b.id], [3, 4]);

  // queuedC overlaps the shared readers /left/x and /left/y, so it waits for
  // them even though it is exclusive maintenance.
  assert.deepEqual(lock.state().pending, [
    { id: 5, path: '/left', mode: 'maintenance' },
  ]);

  a.release();
  b.release();
  const c = await queuedC;
  assert.equal(c.id, 5);
  // The two sibling-branch credentials plus the maintenance credential.
  assert.equal(lock.holderCount, 3);
  c.release();
  sibling1.release();
  sibling2.release();
  await lock.whenIdle();
});

test('cancelling a queued sibling request does not disturb the subtree order', async () => {
  const lock = new TreeLock();
  const initial = await lock.read('/left/a');
  const controller = new AbortController();

  const maintenance = lock.maintain('/left');
  const cancelled = lock.read('/left/b', { signal: controller.signal });
  const surviving = lock.read('/left/c');

  controller.abort();
  await assert.rejects(cancelled, LockCancelledError);
  assert.equal(lock.pendingCount, 2, 'maintenance + surviving reader');

  initial.release();
  const maintenanceCredential = await maintenance;
  maintenanceCredential.release();
  const credential = await surviving;
  assert.equal(credential.id, 4);
  credential.release();

  const idleRead = await lock.read('/left/d');
  assert.equal(idleRead.id, 5);
  idleRead.release();
  await lock.whenIdle();
});

test('a maintenance granted from the queue does not grant overlapping readers early', async () => {
  const lock = new TreeLock();
  const reader = await lock.read('/left/a');

  const maintenance = lock.maintain('/left');
  const childRead = lock.read('/left/a');

  reader.release();
  const maintenanceCredential = await maintenance;

  // Await a microtask turn: childRead must still be pending.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(childRead instanceof Promise, true);
  let settled = false;
  childRead.then(() => {
    settled = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);

  maintenanceCredential.release();
  const childCredential = await childRead;
  childCredential.release();
  await lock.whenIdle();
});
