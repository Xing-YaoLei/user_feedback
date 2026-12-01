/**
 * Long-poll `get()` behavior:
 * - waiting claims are served FIFO when messages arrive;
 * - grace exhaustion settles EVERY pending claim with a closed result;
 * - timeout / abort races settle deterministically;
 * - a get on an already-closed instance returns the cached closure result.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from './helpers.js';

test('a waiting get receives the next published message', async () => {
  const { manager } = createHarness({ graceMs: 10_000 });
  const q = manager.createQueue('wait-message');

  const pending = q.get();
  q.publish({ hello: 'world' });

  const result = await pending;
  assert.equal(result.outcome, 'message');
  assert.equal(result.ok, true);
  assert.equal(result.name, 'wait-message');
  assert.equal(result.generation, 1);
  assert.deepEqual(result.message.payload, { hello: 'world' });
});

test('multiple waiting gets are served distinct messages in FIFO order', async () => {
  const { manager } = createHarness({ graceMs: 10_000 });
  const q = manager.createQueue('wait-many');

  const first = q.get();
  const second = q.get();
  const third = q.get();

  q.publish('a');
  q.publish('b');
  q.publish('c');

  const results = await Promise.all([first, second, third]);
  assert.deepEqual(
    results.map((r) => (r.outcome === 'message' ? r.message.payload : r.outcome)),
    ['a', 'b', 'c'],
  );
  assert.equal(q.snapshot().pendingWaiters, 0);
});

test('grace exhaustion settles all waiting gets with a closed result', async () => {
  const { manager, sched } = createHarness({ graceMs: 100 });
  const q = manager.createQueue('wait-close');

  const sub = q.subscribe({ id: 'conn' });
  await sub.unsubscribe(); // grace armed at t=0

  const indefinite = q.get();
  const timed = q.get({ timeoutMs: 5_000 });

  assert.equal(q.snapshot().pendingWaiters, 2);

  sched.advance(100); // grace expires exactly here

  assert.equal(q.state, 'closed');
  const [r1, r2] = await Promise.all([indefinite, timed]);

  assert.equal(r1.outcome, 'closed');
  assert.equal(r1.ok, false);
  assert.equal(r1.reason, 'grace-expired');
  assert.equal(r1.name, 'wait-close');
  assert.equal(r1.generation, 1);
  assert.equal(typeof r1.closedAt, 'number');

  // The timed waiter is closed by the instance, not by its own timeout.
  assert.equal(r2.outcome, 'closed');
  assert.equal(r2.reason, 'grace-expired');

  assert.equal(q.snapshot().pendingWaiters, 0);
  // Grace timer fired; the long timeout handle was cleared on close.
  assert.equal(sched.pendingCount, 0);

  // Later gets on the ended instance get the same closure result.
  const late = await q.get();
  assert.equal(late.outcome, 'closed');
  assert.equal(late.reason, 'grace-expired');
});

test('a get timeout settles before the grace deadline', async () => {
  const { manager, sched } = createHarness({ graceMs: 100 });
  const q = manager.createQueue('wait-timeout');

  const sub = q.subscribe({ id: 'conn' });
  await sub.unsubscribe(); // deadline t=100

  const pending = q.get({ timeoutMs: 40 });
  sched.advance(40);
  const result = await pending;
  assert.equal(result.outcome, 'timeout');
  assert.equal(result.timeoutMs, 40);

  // The queue is still in grace at t=40.
  assert.equal(q.state, 'open');
  assert.equal(q.snapshot().phase, 'grace');

  // Advancing to the grace boundary closes the instance without touching the
  // already-settled waiter.
  sched.advance(60);
  assert.equal(q.state, 'closed');
  assert.equal(q.closeReason, 'grace-expired');
});

test('an aborted get settles with the aborted outcome', async () => {
  const { manager } = createHarness({ graceMs: 10_000 });
  const q = manager.createQueue('wait-abort');

  const controller = new AbortController();
  const pending = q.get({ signal: controller.signal });
  controller.abort();

  const result = await pending;
  assert.equal(result.outcome, 'aborted');
  assert.equal(q.snapshot().pendingWaiters, 0);
});

test('explicit manager close settles waiting gets with manual reason', async () => {
  const { manager } = createHarness({ graceMs: 10_000 });
  const q = manager.createQueue('wait-manual-close');
  const pending = q.get();

  await manager.closeQueue('wait-manual-close');
  const result = await pending;
  assert.equal(result.outcome, 'closed');
  assert.equal(result.reason, 'manual');
});

test('a message already in the backlog is returned immediately without waiting', async () => {
  const { manager } = createHarness({ graceMs: 10_000 });
  const q = manager.createQueue('wait-backlog');
  q.publish('already-there');

  const result = await q.get();
  assert.equal(result.outcome, 'message');
  assert.equal(result.message.payload, 'already-there');
});
