/**
 * Real-clock integration tests using the default RealScheduler +
 * MicrotaskDelivery. These prove the module works on the actual event loop
 * (the deterministic files cover exact boundary arithmetic). Delays use
 * generous margins to avoid CI flakiness; total runtime is well under a second.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QueueManager } from '../src/index.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('real timers: reconnect cancels grace, re-leave restarts it, expiry closes', async () => {
  const manager = new QueueManager({ graceMs: 70 });
  try {
    const q = manager.createQueue('real-grace-flow');
    q.publish('a');
    q.publish('b');

    const c1 = q.subscribe({ id: 'real-conn-1' });
    await c1.unsubscribe(); // t0: last leave, deadline ~t0+70

    await sleep(35); // inside the first window
    const c2 = q.subscribe({ id: 'real-conn-2' }); // reconnect -> reclaim revoked
    assert.equal(q.state, 'open');
    assert.equal(q.snapshot().phase, 'serving');

    // Drain the preserved backlog while reconnected.
    const first = await q.get();
    const second = await q.get();
    assert.equal(first.message.payload, 'a');
    assert.equal(second.message.payload, 'b');

    await c2.unsubscribe(); // re-leave around t~40 -> fresh deadline ~t~110

    await sleep(45); // ~45ms into the second 70ms window
    assert.equal(q.state, 'open', 'fresh window has not elapsed yet');

    await sleep(55); // comfortably past the restarted deadline
    assert.equal(q.state, 'closed');
    assert.equal(q.closeReason, 'grace-expired');
  } finally {
    await manager.dispose();
  }
});

test('real timers: waiting get receives closed result and same-name rebuild is immediate', async () => {
  const manager = new QueueManager({ graceMs: 50 });
  try {
    const q1 = manager.createQueue('real-rebuild-flow');
    const conn = q1.subscribe({ id: 'real-conn' });
    await conn.unsubscribe();

    const waiting = q1.get();
    await sleep(90); // grace 50 definitely exhausted
    const closed = await waiting;
    assert.equal(closed.outcome, 'closed');
    assert.equal(closed.reason, 'grace-expired');
    assert.equal(closed.generation, 1);

    // Immediate same-name rebuild with the default real scheduler.
    const q2 = manager.createQueue('real-rebuild-flow');
    assert.equal(q2.generation, 2);
    assert.equal(manager.getQueue('real-rebuild-flow'), q2);

    q2.publish('after-rebuild');
    const message = await q2.get();
    assert.equal(message.outcome, 'message');
    assert.equal(message.message.generation, 2);
    assert.equal(message.message.payload, 'after-rebuild');

    // Old instance rejects new publishes.
    assert.throws(() => q1.publish('stale'), (e) => e.code === 'QUEUE_CLOSED');
  } finally {
    await manager.dispose();
  }
});

test('real timers: onReclaim hook fires after grace expiry with generation info', async () => {
  const reclaims = [];
  const manager = new QueueManager({
    graceMs: 40,
    onReclaim: (info) => reclaims.push(info),
  });
  try {
    const q = manager.createQueue('real-reclaim-hook');
    q.publish('leftover');
    const sub = q.subscribe({ id: 'c' });
    await sub.unsubscribe();

    await sleep(90);
    assert.equal(q.state, 'closed');
    assert.equal(reclaims.length, 1);
    assert.equal(reclaims[0].name, 'real-reclaim-hook');
    assert.equal(reclaims[0].generation, 1);
    assert.equal(reclaims[0].backlogRemaining, 1);
  } finally {
    await manager.dispose();
  }
});
