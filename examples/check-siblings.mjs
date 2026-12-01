/**
 * The two-sibling-subtree reproduction, as an assertion-style check without
 * the test runner. Useful as a quick smoke check:
 *
 *   node examples/two-subtrees.mjs        # narrative demo
 *   node test/../examples/check-siblings.mjs  # this file
 */
import assert from 'node:assert/strict';
import { TreeLock } from '../index.js';

const lock = new TreeLock();
const grants = [];
const track = (label, promise) =>
  promise.then((credential) => {
    grants.push({ label, id: credential.id, path: credential.path });
    return credential;
  });

const leftReader = await track('left-read-0', lock.read('/left/item'));
const maintenance = track('left-maintenance', lock.maintain('/left'));
const leftRead1 = track('left-read-1', lock.read('/left/item'));
const leftRead2 = track('left-read-2', lock.read('/left/other'));

const rightA = await track('right-read-a', lock.read('/right/item'));
const rightB = await track('right-read-b', lock.read('/right/deep/leaf'));
const rightC = await track('right-read-c', lock.read('/right/other'));

assert.deepEqual(grants.map((grant) => grant.label), [
  'left-read-0',
  'right-read-a',
  'right-read-b',
  'right-read-c',
]);
assert.equal(lock.pendingCount, 3);
assert.equal(lock.holderCount, 4);

leftReader.release();
const maintenanceCredential = await maintenance;
assert.equal(maintenanceCredential.path, '/left');
const rightD = await track('right-read-d', lock.read('/right/item'));
assert.equal(lock.pendingCount, 2);

maintenanceCredential.release();
await leftRead1;
await leftRead2;

const leftOrder = grants
  .filter((grant) => grant.path.startsWith('/left'))
  .map((grant) => grant.label);
assert.deepEqual(leftOrder, [
  'left-read-0',
  'left-maintenance',
  'left-read-1',
  'left-read-2',
]);

for (const credential of [
  ...(await Promise.all([leftRead1, leftRead2, rightA, rightB, rightC, rightD])),
]) {
  credential.release();
}
await lock.whenIdle();
console.log('sibling reproduction OK:', leftOrder.join(' -> '));
