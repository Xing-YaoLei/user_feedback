/**
 * Grace-period semantics for CODE-217:
 * - timer arms ONLY when the last subscriber leaves;
 * - reconnect inside the window cancels the timer and revokes the reclaim;
 * - a later leave restarts a full fresh window;
 * - expiry ends the instance at the exact boundary;
 * - the preserved backlog (including messages published during grace) is
 *   readable by the reconnecting client.
 *
 * All timing is driven by {@link ManualScheduler}; no real waiting.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, watchQueue } from './helpers.js';

const GRACE = 100;

test('grace timer starts only when the last subscriber leaves', async () => {
  const { manager, sched, reclaimInfos } = createHarness({ graceMs: GRACE });
  const q = manager.createQueue('last-leave');
  q.publish('m0');

  const first = q.subscribe({ id: 'conn-a' });
  const second = q.subscribe({ id: 'conn-b' });

  await first.unsubscribe(); // one subscriber remains
  assert.equal(q.snapshot().subscriberCount, 1);
  assert.equal(q.snapshot().phase, 'serving');

  // Advancing far beyond the grace window must NOT close the queue while a
  // subscriber is still present.
  sched.advance(10_000);
  assert.equal(q.state, 'open');
  assert.equal(q.snapshot().phase, 'serving');
  assert.equal(sched.pendingCount, 0);

  await second.unsubscribe(); // now the LAST subscriber leaves
  assert.equal(q.snapshot().subscriberCount, 0);
  assert.equal(q.snapshot().phase, 'grace');
  assert.equal(sched.pendingCount, 1);
  // The clock already advanced 10_000ms while one subscriber remained, so the
  // new window is measured from the last leave at t=10_000.
  assert.equal(q.snapshot().graceDeadlineAt, 10_000 + GRACE);

  sched.advance(GRACE - 1); // t = 10_099
  assert.equal(q.state, 'open', 'one millisecond before the deadline the instance stays open');

  sched.advance(1); // t = 10_100, exactly the grace boundary
  assert.equal(q.state, 'closed');
  assert.equal(q.closeReason, 'grace-expired');
  assert.equal(q.snapshot().phase, 'closed');

  // The reclaim callback is delivered through the (microtask) plane.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reclaimInfos.length, 1);
  assert.equal(reclaimInfos[0].generation, 1);
});

test('reconnect within grace cancels the pending reclaim and preserves the backlog', async () => {
  const { manager, sched, reclaimInfos } = createHarness({ graceMs: GRACE });
  const q = manager.createQueue('reconnect');
  const events = watchQueue(q);

  q.publish({ n: 1 });
  q.publish({ n: 2 });

  const c1 = q.subscribe({ id: 'conn-1' });
  await c1.unsubscribe(); // t=0, deadline t=100

  sched.advance(40);
  assert.equal(q.snapshot().phase, 'grace');

  // A switching client reconnects before the deadline.
  const c2 = q.subscribe({ id: 'conn-2' });
  assert.equal(q.snapshot().phase, 'serving');
  assert.equal(q.snapshot().subscriberCount, 1);

  const cancelled = events.find((e) => e.event === 'grace:cancelled');
  assert.ok(cancelled, 'grace:cancelled event emitted');
  assert.equal(cancelled.payload.revokedReclaim, true);
  assert.equal(cancelled.payload.reason, 'reconnect');

  // The old deadline has passed; the revoked reclaim must not fire.
  sched.advance(1_000);
  assert.equal(q.state, 'open');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reclaimInfos.length, 0);

  // Original backlog is intact and FIFO.
  const r1 = await q.get();
  assert.equal(r1.outcome, 'message');
  assert.deepEqual(r1.message.payload, { n: 1 });
  const r2 = await q.get();
  assert.equal(r2.outcome, 'message');
  assert.deepEqual(r2.message.payload, { n: 2 });

  // A short long-poll timeout is driven by the same scheduler.
  const empty = q.get({ timeoutMs: 50 });
  sched.advance(50);
  const timeoutResult = await empty;
  assert.equal(timeoutResult.outcome, 'timeout');

  await c2.unsubscribe();
});

test('leaving again restarts a full fresh grace window from the new leave time', async () => {
  const { manager, sched } = createHarness({ graceMs: GRACE });
  const q = manager.createQueue('restart-timer');

  const c1 = q.subscribe({ id: 'conn-1' });
  await c1.unsubscribe(); // leave #1 at t=0 -> deadline 100

  sched.advance(60); // t=60
  const c2 = q.subscribe({ id: 'conn-2' }); // reconnect cancels the first timer
  assert.equal(q.snapshot().phase, 'serving');

  sched.advance(10); // t=70
  await c2.unsubscribe(); // leave #2 at t=70 -> brand-new deadline 170
  assert.equal(q.snapshot().phase, 'grace');
  assert.equal(q.snapshot().graceStartedAt, 70);
  assert.equal(q.snapshot().graceDeadlineAt, 170);

  sched.advance(99); // t=169: 99ms into the second window
  assert.equal(q.state, 'open', 'the timer must have restarted, not kept the old t=100 deadline');

  sched.advance(1); // t=170
  assert.equal(q.state, 'closed');
  assert.equal(q.closeReason, 'grace-expired');
});

test('messages published while the queue is in grace join the preserved backlog', async () => {
  const { manager, sched } = createHarness({ graceMs: GRACE });
  const q = manager.createQueue('grace-backlog');

  const c1 = q.subscribe({ id: 'conn-1' });
  await c1.unsubscribe();

  q.publish('before-reconnect-1');
  q.publish('before-reconnect-2');
  sched.advance(30);
  q.publish('during-grace-1');
  q.publish('during-grace-2');

  // Reconnect with the same stable connection id after the old subscription
  // was removed — allowed.
  q.subscribe({ id: 'conn-1' });

  const payloads = [];
  for (let i = 0; i < 4; i += 1) {
    const result = await q.get();
    assert.equal(result.outcome, 'message');
    payloads.push(result.message.payload);
  }
  assert.deepEqual(payloads, [
    'before-reconnect-1',
    'before-reconnect-2',
    'during-grace-1',
    'during-grace-2',
  ]);
});

test('a per-queue graceMs override is honored', async () => {
  const { manager, sched } = createHarness({ graceMs: 10_000 });
  const q = manager.createQueue('short-grace', { graceMs: 25 });
  assert.equal(q.snapshot().graceMs, 25);

  const sub = q.subscribe({ id: 'c' });
  await sub.unsubscribe();

  sched.advance(24);
  assert.equal(q.state, 'open');
  sched.advance(1);
  assert.equal(q.state, 'closed');
  assert.equal(q.closeReason, 'grace-expired');
});

test('repeated unsubscribe of an unknown id is a no-op for the timer', async () => {
  const { manager, sched } = createHarness({ graceMs: GRACE });
  const q = manager.createQueue('idempotent-leave');
  const sub = q.subscribe({ id: 'c' });
  await sub.unsubscribe();
  assert.equal(q.snapshot().phase, 'grace');

  const again = await q.unsubscribe('c');
  assert.equal(again.ok, false);
  assert.equal(again.outcome, 'not-found');
  assert.equal(q.snapshot().phase, 'grace');
  assert.equal(sched.pendingCount, 1);

  const unknown = await q.unsubscribe('never-existed');
  assert.equal(unknown.outcome, 'not-found');
  sched.advance(GRACE);
  assert.equal(q.state, 'closed');
});
