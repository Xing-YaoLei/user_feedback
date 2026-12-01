/**
 * Same-name rebuild and generation identity (CODE-217):
 * - two creations under one name are distinct generations with independent
 *   sequence numbers, backlogs and subscription maps;
 * - a rebuild is accepted immediately after grace exhaustion;
 * - declaring an already-open queue is idempotent;
 * - explicit `replace` supersedes an open generation;
 * - stale operations on a closed generation are rejected / return closure;
 * - generation counters are per name and names are independent.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from './helpers.js';

test('same name after grace expiry creates a new generation with an empty backlog', async () => {
  const { manager, sched } = createHarness({ graceMs: 100 });
  const q1 = manager.createQueue('orders');
  q1.publish({ order: 1 });
  q1.publish({ order: 2 });

  const conn = q1.subscribe({ id: 'conn-1' });
  await conn.unsubscribe();
  sched.advance(100);
  assert.equal(q1.state, 'closed');

  // Client immediately rebuilds the same name.
  const q2 = manager.createQueue('orders');
  assert.notEqual(q2, q1);
  assert.equal(q2.name, 'orders');
  assert.equal(q2.generation, 2);
  assert.equal(q2.id, 'orders#2');
  assert.equal(manager.getQueue('orders'), q2);
  assert.equal(q2.snapshot().backlogLength, 0);

  // New instance accepts new operations; its sequence restarts at 1.
  const receipt = q2.publish({ order: 3 });
  assert.equal(receipt.messageId, 'orders#2:msg-1');
  const got = await q2.get();
  assert.equal(got.outcome, 'message');
  assert.equal(got.message.messageId, 'orders#2:msg-1');
  assert.deepEqual(got.message.payload, { order: 3 });

  // The old generation retains its own original backlog.
  const oldBacklog = q1.peekBacklog();
  assert.deepEqual(oldBacklog.map((m) => m.seq), [1, 2]);
  assert.deepEqual(oldBacklog.map((m) => m.messageId), [
    'orders#1:msg-1',
    'orders#1:msg-2',
  ]);

  // History records both creations in order.
  const history = manager.generationHistory('orders');
  assert.deepEqual(history.map((s) => s.generation), [1, 2]);
  assert.deepEqual(history.map((s) => s.state), ['closed', 'open']);
});

test('createQueue on an open head is an idempotent declaration', () => {
  const { manager } = createHarness();
  const first = manager.createQueue('declared');
  const second = manager.createQueue('declared', { graceMs: 1 });
  assert.equal(first, second);
  assert.equal(first.generation, 1);
  assert.equal(manager.generationHistory('declared').length, 1);
});

test('createQueue with replace closes the open head as replaced and starts a new generation', () => {
  const { manager } = createHarness();
  const q1 = manager.createQueue('rebuilt-while-open');
  q1.publish('old-message');
  const sub = q1.subscribe({ id: 'old-conn' });

  const q2 = manager.createQueue('rebuilt-while-open', { replace: true });
  assert.notEqual(q2, q1);
  assert.equal(q2.generation, 2);
  assert.equal(q1.state, 'closed');
  assert.equal(q1.closeReason, 'replaced');
  assert.equal(sub.active, false);
  assert.equal(manager.getQueue('rebuilt-while-open'), q2);
  assert.equal(q2.snapshot().subscriberCount, 0);
  assert.equal(q2.snapshot().backlogLength, 0);
});

test('operations on a stale closed instance are rejected with generation context', async () => {
  const { manager, sched } = createHarness({ graceMs: 10 });
  const q1 = manager.createQueue('stale');
  const sub = q1.subscribe({ id: 'c' });
  await sub.unsubscribe();
  sched.advance(10);
  assert.equal(q1.state, 'closed');

  assert.throws(
    () => q1.publish('late'),
    (error) => error.code === 'QUEUE_CLOSED' && error.name === 'QueueClosedError' &&
      error.generation === 1 && error.reason === 'grace-expired',
  );
  assert.throws(
    () => q1.subscribe({ id: 'new' }),
    (error) => error.code === 'QUEUE_CLOSED' && error.generation === 1,
  );

  // Pulls still receive the closure result rather than throwing.
  const result = await q1.get();
  assert.equal(result.outcome, 'closed');
  assert.equal(result.generation, 1);
});

test('generation counters are per name and different names stay independent', async () => {
  const { manager, sched } = createHarness({ graceMs: 10 });

  const alpha1 = manager.createQueue('alpha');
  const beta1 = manager.createQueue('beta');
  assert.equal(alpha1.generation, 1);
  assert.equal(beta1.generation, 1);

  alpha1.publish('alpha-only');
  beta1.publish('beta-only');

  const alphaGot = await alpha1.get();
  const betaGot = await beta1.get();
  assert.equal(alphaGot.message.payload, 'alpha-only');
  assert.equal(betaGot.message.payload, 'beta-only');

  // Close and rebuild alpha only.
  const aSub = alpha1.subscribe({ id: 'a' });
  await aSub.unsubscribe();
  sched.advance(10);
  const alpha2 = manager.createQueue('alpha');
  assert.equal(alpha2.generation, 2);
  assert.equal(manager.getQueue('beta'), beta1, 'beta is unaffected');
  assert.equal(manager.getQueue('alpha'), alpha2);

  // Rebuilding beta later starts at generation 2 for beta's own counter.
  const bSub = beta1.subscribe({ id: 'b' });
  await bSub.unsubscribe();
  sched.advance(10);
  const beta2 = manager.createQueue('beta');
  assert.equal(beta2.generation, 2);

  assert.deepEqual(manager.listQueues().map((s) => s.name).sort(), ['alpha', 'beta']);
});

test('listQueues excludes closed heads and listAllHeads includes them', async () => {
  const { manager, sched } = createHarness({ graceMs: 10 });
  const q = manager.createQueue('listed');
  const sub = q.subscribe({ id: 'c' });
  await sub.unsubscribe();
  sched.advance(10);

  assert.deepEqual(manager.listQueues(), []);
  const heads = manager.listAllHeads();
  assert.equal(heads.length, 1);
  assert.equal(heads[0].name, 'listed');
  assert.equal(heads[0].state, 'closed');

  manager.createQueue('listed');
  assert.equal(manager.listQueues().length, 1);
  // `_current` keeps the newest head per name; both generations are in history.
  const newHeads = manager.listAllHeads();
  assert.equal(newHeads.length, 1);
  assert.equal(newHeads[0].generation, 2);
  assert.equal(manager.generationHistory('listed').length, 2);
});

test('invalid queue names are rejected', () => {
  const { manager } = createHarness();
  assert.throws(() => manager.createQueue(''), /Invalid queue name/);
  assert.throws(() => manager.createQueue('   '), /Invalid queue name/);
  assert.throws(() => manager.createQueue(null), /Invalid queue name/);
  assert.throws(() => manager.createQueue(42), /Invalid queue name/);
});
