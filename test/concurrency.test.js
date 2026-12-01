/**
 * Concurrency / recovery / reclamation interleaving coverage:
 * - a 40-cycle same-name rebuild storm with generation and backlog invariants;
 * - a seeded randomized operation interleaving across several names with
 *   pending claims, advancing a manual clock and checking global invariants;
 * - competing push delivery and handler-failure requeue.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QueueManager, ManualScheduler, MicrotaskDelivery } from '../src/index.js';
import { createHarness, mulberry32, tick } from './helpers.js';

test('rebuild storm: 40 sequential same-name generations stay isolated', async () => {
  const { manager, sched } = createHarness({ graceMs: 30 });
  const CYCLES = 40;
  /** @type {Map<object, number>} */
  const publishedByInstance = new Map();

  for (let i = 1; i <= CYCLES; i += 1) {
    const q = manager.createQueue('storm');
    assert.equal(q.generation, i, `cycle ${i} gets generation ${i}`);
    assert.equal(q.id, `storm#${i}`);

    const receipt = q.publish(`message-${i}`);
    assert.equal(receipt.messageId, `storm#${i}:msg-1`);
    publishedByInstance.set(q, 1);

    const sub = q.subscribe({ id: `conn-${i}` });
    await sub.unsubscribe(); // last leave -> grace (fresh window each cycle)

    sched.advance(31); // graceMs=30, boundary included
    assert.equal(q.state, 'closed', `generation ${i} reclaimed`);
    assert.equal(q.closeReason, 'grace-expired');

    // Immediate same-name rebuild on the next loop iteration.
  }

  await tick(); // drain microtask callback plane

  assert.equal(manager.generationHistory('storm').length, CYCLES);
  const instances = manager.generationHistory('storm');
  assert.deepEqual(instances.map((s) => s.generation), Array.from({ length: CYCLES }, (_, i) => i + 1));
  assert.equal(manager.getQueue('storm'), undefined, 'last generation closed, no rebuild yet');

  // Every generation retained its own single message; nothing leaked across.
  let totalBacklog = 0;
  const allInstances = manager._generations.get('storm');
  for (const q of allInstances) {
    assert.equal(q.backlog.length, publishedByInstance.get(q));
    assert.equal(q.backlog[0].generation, q.generation);
    assert.equal(q.backlog[0].payload, `message-${q.generation}`);
    totalBacklog += q.backlog.length;
  }
  assert.equal(totalBacklog, CYCLES);
  assert.equal(sched.pendingCount, 0);
});

test('seeded randomized interleaving preserves generation and waiter invariants', async () => {
  const rng = mulberry32(217217);
  const sched = new ManualScheduler(0);
  const manager = new QueueManager({
    graceMs: 50,
    scheduler: sched,
    delivery: new MicrotaskDelivery(),
  });

  const NAMES = ['a', 'b', 'c', 'd'];
  /** @type {Map<string, import('../src/queue-instance.js').QueueInstance>} */
  const current = new Map();
  /** @type {Map<string, Set<string>>} active subscriber ids per name */
  const activeSubs = new Map(NAMES.map((n) => [n, new Set()]));
  /** @type {Array<{promise: Promise<object>, name: string, generation: number}>} */
  const pendingGets = [];
  /** @type {Map<object, number>} */
  const publishedCount = new Map();

  const STEPS = 300;
  for (let step = 0; step < STEPS; step += 1) {
    const roll = rng();
    const name = NAMES[Math.floor(rng() * NAMES.length)];
    let q = current.get(name) ?? manager.getQueue(name);
    if (q && q.state === 'open') current.set(name, q);

    if (roll < 0.14) {
      // create / declare
      if (!manager.getQueue(name)) {
        q = manager.createQueue(name);
        current.set(name, q);
        publishedCount.set(q, 0);
      } else {
        q = manager.getQueue(name);
        current.set(name, q);
      }
    } else if (roll < 0.38) {
      // publish
      q = manager.getQueue(name);
      if (q) {
        q.publish({ step, name, payload: rng() });
        publishedCount.set(q, (publishedCount.get(q) ?? 0) + 1);
      }
    } else if (roll < 0.58) {
      // subscribe
      q = manager.getQueue(name);
      if (q) {
        const id = `sub-${step}-${Math.floor(rng() * 1e6)}`;
        q.subscribe({ id });
        activeSubs.get(name).add(id);
      }
    } else if (roll < 0.78) {
      // unsubscribe one tracked subscriber
      const ids = [...activeSubs.get(name)];
      if (ids.length > 0 && q) {
        const id = ids[Math.floor(rng() * ids.length)];
        const result = await q.unsubscribe(id);
        if (result.ok) activeSubs.get(name).delete(id);
      }
    } else if (roll < 0.9) {
      // long poll
      q = manager.getQueue(name);
      if (q) {
        const generation = q.generation;
        const promise = q.get({ timeoutMs: 200 });
        pendingGets.push({ promise, name, generation });
      }
    } else {
      // advance the clock randomly (may expire grace windows / get timeouts)
      sched.advance(Math.floor(rng() * 120));
    }

    // Cheap invariant every step: manager view matches instance state.
    const head = manager.getQueueHead(name);
    if (head) {
      const live = manager.getQueue(name);
      if (head.state === 'open') assert.equal(live, head);
      else assert.equal(live, undefined);
    }
  }

  // Wind down: leave every subscriber, then advance far enough to close all.
  for (const name of NAMES) {
    const q = manager.getQueue(name);
    for (const id of [...activeSubs.get(name)]) {
      if (q) await q.unsubscribe(id);
    }
    activeSubs.get(name).clear();
  }
  sched.advance(10_000);
  await tick();

  // Every pending get settled with a valid discriminated result.
  const results = await Promise.all(pendingGets.map((g) => g.promise));
  for (const result of results) {
    assert.ok(
      ['message', 'closed', 'timeout', 'aborted'].includes(result.outcome),
      `unexpected get outcome ${result.outcome}`,
    );
    if (result.outcome === 'message') {
      assert.equal(result.message.generation, result.generation);
      assert.equal(result.message.name, result.name);
    }
    if (result.outcome === 'closed') {
      assert.ok(['grace-expired', 'manual', 'replaced', 'manager-disposed'].includes(result.reason));
    }
  }

  // All open heads were reclaimed by the big advance; no timers remain.
  for (const name of NAMES) {
    assert.equal(manager.getQueue(name), undefined, `name ${name} ended`);
  }
  assert.equal(sched.pendingCount, 0);

  // Published counters match per instance and every stored message carries
  // its own generation (no cross-generation contamination).
  for (const [instance, count] of publishedCount) {
    assert.equal(instance.stats.published, count);
    for (const message of instance.backlog) {
      assert.equal(message.generation, instance.generation);
      assert.equal(message.name, instance.name);
      assert.ok(message.messageId.startsWith(`${instance.name}#${instance.generation}:`));
    }
  }
});

test('push subscribers compete for messages and a handler replays the preserved backlog', async () => {
  const { manager } = createHarness({ graceMs: 10_000 });
  const q = manager.createQueue('push');

  const gotA = [];
  const gotB = [];
  q.subscribe({ id: 'push-a', handler: (m) => gotA.push(m.payload) });
  q.subscribe({ id: 'push-b', handler: (m) => gotB.push(m.payload) });

  q.publish('m1');
  q.publish('m2');
  q.publish('m3');
  q.publish('m4');

  // Competing consumers: each message delivered exactly once across A/B with
  // round-robin fairness.
  assert.equal(gotA.length + gotB.length, 4);
  assert.deepEqual([...gotA, ...gotB].sort(), ['m1', 'm2', 'm3', 'm4']);
  assert.equal(gotA.length, 2);
  assert.equal(gotB.length, 2);

  // A late handler subscription replays/drains the existing backlog.
  const q2 = manager.createQueue('replay-push');
  q2.publish('backlog-1');
  q2.publish('backlog-2');
  const replayed = [];
  q2.subscribe({ id: 'late-handler', handler: (m) => replayed.push(m.payload) });
  assert.deepEqual(replayed, ['backlog-1', 'backlog-2']);
  assert.equal(q2.snapshot().backlogLength, 0);
});

test('a throwing push handler requeues the message and reports subscription:error', async () => {
  const { manager } = createHarness({ graceMs: 10_000 });
  const q = manager.createQueue('handler-error');
  const errors = [];
  q.on('subscription:error', (e) => errors.push(e));

  let shouldThrow = true;
  q.subscribe({
    id: 'flaky',
    handler: (message) => {
      if (shouldThrow) {
        shouldThrow = false;
        throw new Error('handler boom');
      }
    },
  });

  q.publish('retry-me'); // pump attempts delivery, handler throws -> requeue

  assert.equal(errors.length, 1);
  assert.equal(errors[0].subscriptionId, 'flaky');
  assert.match(errors[0].error.message, /handler boom/);

  // The message is still claimable via pull and a later delivery succeeds.
  const result = await q.get();
  assert.equal(result.outcome, 'message');
  assert.equal(result.message.payload, 'retry-me');
});
