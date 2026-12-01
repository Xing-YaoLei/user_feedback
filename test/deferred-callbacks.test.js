/**
 * The CODE-217 interleaving requirement:
 *
 *   "将旧实例的发布回执、退订和回收回调延迟到重建以后，
 *    新的订阅关系和积压仍以新实例内接受的操作为准。"
 *
 * This file drives the module with a ManualScheduler (time) and a
 * ManualDelivery (callback timing) plus a controllable receipt adapter, and
 * pins the exact interleaving:
 *
 *   gen1 publish (receipt confirmation pending)
 *   gen1 subscriber leaves -> grace armed, unsubscribe ack queued
 *   clock advances -> gen1 grace expires -> closed; reclaim callback queued
 *   client immediately rebuilds the same name -> gen2 created and accepts ops
 *   gen1's late receipt confirmation arrives
 *   delivery flushed -> gen1 callbacks run in enqueue order, all gen1-tagged
 *
 * then asserts generation isolation of subscribers and backlog.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  QueueManager,
  ManualScheduler,
  ManualDelivery,
  MicrotaskDelivery,
} from '../src/index.js';
import { deferred, tick, watchQueue } from './helpers.js';

test('old generation receipt/unsubscribe/reclaim callbacks are delivered after rebuild and stay isolated', async () => {
  const sched = new ManualScheduler(0);
  const delivery = new ManualDelivery();

  /** @type {Array<{message:object, ctx:object, resolve:Function, reject:Function}>} */
  const receiptGates = [];
  /** @type {Array<object>} */
  const reclaimCalls = [];

  // `life` records synchronous lifecycle facts; `order` records the actual
  // execution order of the three deferred callback side effects.
  const life = [];
  const order = [];

  const manager = new QueueManager({
    graceMs: 100,
    scheduler: sched,
    delivery,
    receiptAdapter: {
      confirm(message, ctx) {
        const gate = deferred();
        receiptGates.push({ message, ctx, resolve: gate.resolve, reject: gate.reject });
        return gate.promise;
      },
    },
    onReclaim(info) {
      reclaimCalls.push(info);
      order.push(`reclaim:g${info.generation}`);
    },
  });

  manager.on('queue:created', (s) => life.push(`created:g${s.generation}`));
  manager.on('queue:closed', (s) => life.push(`closed:g${s.generation}:${s.closeReason}`));
  manager.on('unsubscribe:ack', (ack) => order.push(`unsubscribe-ack:g${ack.generation}`));
  manager.on('publish:receipt', (event) => order.push(`publish-receipt:g${event.generation}`));

  // ---- gen1: publish with a delayed receipt confirmation ------------------
  const q1 = manager.createQueue('jobs');
  const q1Events = watchQueue(q1);
  const receipt1 = q1.publish({ id: 1, body: 'original backlog' });
  assert.equal(receipt1.messageId, 'jobs#1:msg-1');
  assert.equal(receiptGates.length, 1);
  assert.equal(receiptGates[0].ctx.generation, 1);

  // ---- gen1: subscriber connects then leaves (last -> grace armed) ---------
  q1.subscribe({ id: 'conn-A' });
  const unsubAckPromise = q1.unsubscribe('conn-A'); // intentionally not awaited
  assert.equal(sched.pendingCount, 1, 'one grace timer live');
  assert.equal(delivery.pending, 1, 'unsubscribe callback queued, not delivered');

  // ---- grace exhausts: gen1 ends; reclaim callback is queued --------------
  sched.advance(100);
  assert.equal(q1.state, 'closed');
  assert.equal(q1.closeReason, 'grace-expired');
  assert.equal(delivery.pending, 2, 'unsubscribe + reclaim callbacks queued');
  assert.deepEqual(life, ['created:g1', 'closed:g1:grace-expired']);
  assert.deepEqual(order, [], 'no deferred callback side effect ran yet');

  // ---- client immediately rebuilds the same name and uses gen2 -------------
  const q2 = manager.createQueue('jobs');
  const q2Events = watchQueue(q2);
  assert.equal(q2.generation, 2);
  assert.equal(q2.id, 'jobs#2');
  assert.equal(manager.getQueue('jobs'), q2);

  q2.publish({ id: 2, body: 'new generation backlog' });
  q2.subscribe({ id: 'conn-B' });
  assert.deepEqual(life, ['created:g1', 'closed:g1:grace-expired', 'created:g2']);

  // ---- the old instance's publish receipt is confirmed late ----------------
  receiptGates[0].resolve({ confirmed: true, via: 'late-receipt-adapter' });
  await tick(); // let the adapter promise chain enqueue the routed callback
  assert.equal(delivery.pending, 3, 'unsubscribe, reclaim, publish-receipt queued');

  // ---- now release the old generation's callbacks (after rebuild) ----------
  const executed = delivery.flush();
  assert.equal(executed, 3);
  await tick(); // router `callback:delivered` reactions / promise chains

  // All three old callbacks ran, in enqueue order, after gen2 was created.
  assert.deepEqual(order, [
    'unsubscribe-ack:g1',
    'reclaim:g1',
    'publish-receipt:g1',
  ]);

  const createdG2Index = life.indexOf('created:g2');
  assert.ok(createdG2Index >= 0);
  for (const entry of order) {
    assert.match(entry, /g1$/, `every deferred callback belongs to gen1: ${entry}`);
  }

  // The deferred operation promises resolve with generation-tagged results.
  const unsubResult = await unsubAckPromise;
  assert.equal(unsubResult.ok, true);
  assert.equal(unsubResult.outcome, 'unsubscribed');
  assert.equal(unsubResult.generation, 1);
  assert.equal(unsubResult.subscriptionId, 'conn-A');
  assert.equal(unsubResult.graceArmed, true);

  const confirmation = await receipt1.confirmation;
  assert.deepEqual(confirmation, { confirmed: true, via: 'late-receipt-adapter' });

  // Reclaim hook observed gen1's final state: the original message still there.
  assert.equal(reclaimCalls.length, 1);
  assert.equal(reclaimCalls[0].name, 'jobs');
  assert.equal(reclaimCalls[0].generation, 1);
  assert.equal(reclaimCalls[0].reason, 'grace-expired');
  assert.equal(reclaimCalls[0].backlogRemaining, 1);
  assert.equal(reclaimCalls[0].stats.published, 1);
  // The last subscriber left before the grace window; the active map is empty
  // at reclamation (the departing connection id is on the unsubscribe record).
  assert.deepEqual(reclaimCalls[0].subscriberIdsAtClose, []);

  // ---- new generation state is governed ONLY by gen2 accepted operations --
  assert.equal(q2.snapshot().backlogLength, 1);
  assert.deepEqual(q2.snapshot().subscriptionIds, ['conn-B']);
  const gen2Message = await q2.get();
  assert.equal(gen2Message.outcome, 'message');
  assert.equal(gen2Message.message.messageId, 'jobs#2:msg-1');
  assert.deepEqual(gen2Message.message.payload, { id: 2, body: 'new generation backlog' });

  // ---- old generation state is untouched by its own late callbacks --------
  assert.equal(q1.state, 'closed');
  assert.equal(q1.backlog.length, 1);
  assert.equal(q1.backlog[0].messageId, 'jobs#1:msg-1');
  assert.throws(
    () => q1.publish({ id: 3 }),
    (error) => error.code === 'QUEUE_CLOSED' && error.generation === 1,
  );

  // Per-instance event streams never cross generations.
  assert.ok(
    q1Events.some((e) => e.event === 'publish' && e.payload.messageId === 'jobs#1:msg-1'),
  );
  assert.ok(
    !q1Events.some((e) => String(e.payload?.messageId ?? '').startsWith('jobs#2')),
    'gen1 event log must not contain gen2 messages',
  );
  assert.ok(
    q2Events.some((e) => e.event === 'publish' && e.payload.messageId === 'jobs#2:msg-1'),
  );
  assert.ok(
    !q2Events.some((e) => String(e.payload?.messageId ?? '').startsWith('jobs#1')),
    'gen2 event log must not contain gen1 messages',
  );

  // No timer remains: gen1 grace fired; gen2 has an active subscriber.
  assert.equal(sched.pendingCount, 0);
});

test('without a rebuild the reclaim callback still fires exactly once with final stats', async () => {
  const sched = new ManualScheduler(0);
  const delivery = new ManualDelivery();
  /** @type {Array<object>} */
  const reclaims = [];

  const manager = new QueueManager({
    graceMs: 50,
    scheduler: sched,
    delivery,
    onReclaim: (info) => reclaims.push(info),
  });

  const q = manager.createQueue('solo');
  q.publish('leftover-1');
  q.publish('leftover-2');
  const sub = q.subscribe({ id: 'c' });
  const ack = q.unsubscribe('c');

  sched.advance(50);
  assert.equal(q.state, 'closed');
  assert.equal(reclaims.length, 0, 'manual delivery holds the reclaim callback');
  assert.equal(delivery.pending, 2); // unsubscribe ack + reclaim

  delivery.flush();
  assert.equal(reclaims.length, 1, 'reclaim hook ran after flush');
  assert.equal(reclaims[0].generation, 1);
  assert.equal(reclaims[0].backlogRemaining, 2);
  assert.equal(reclaims[0].stats.published, 2);
  assert.equal(reclaims[0].reason, 'grace-expired');

  await tick();
  const unsubscribeResult = await ack;
  assert.equal(unsubscribeResult.ok, true);

  // Flushing an empty queue is a no-op and the callback is not duplicated.
  assert.equal(delivery.flush(), 0);
  assert.equal(reclaims.length, 1);
});

test('default microtask delivery orders a promise-chain rebuild before the reclaim callback', async () => {
  const sched = new ManualScheduler(0);
  const order = [];

  const manager = new QueueManager({
    graceMs: 100,
    scheduler: sched,
    delivery: new MicrotaskDelivery(),
    onReclaim: (info) => order.push(`reclaim-g${info.generation}`),
  });
  manager.on('queue:created', (s) => order.push(`created-g${s.generation}`));

  const q1 = manager.createQueue('promise-chain');
  const sub = q1.subscribe({ id: 'c' });
  await sub.unsubscribe();

  // A waiting pull is how the client learns the instance ended.
  const waiting = q1.get();
  waiting.then((result) => {
    if (result.outcome === 'closed') {
      const q2 = manager.createQueue('promise-chain'); // rebuild from the result chain
      order.push(`rebuilt-g${q2.generation}`);
    }
  });

  sched.advance(100); // grace expires -> get settled closed -> reclaim posted
  await tick(); // drain microtasks (result reactions + microtask delivery)

  const rebuiltIndex = order.indexOf('rebuilt-g2');
  const reclaimIndex = order.indexOf('reclaim-g1');
  assert.ok(rebuiltIndex >= 0, 'the promise-chain rebuild happened');
  assert.ok(reclaimIndex >= 0, 'the reclaim callback eventually ran');
  assert.ok(
    rebuiltIndex < reclaimIndex,
    `rebuild must be observed before old reclaim callback; order=${JSON.stringify(order)}`,
  );
  assert.equal(manager.getQueue('promise-chain').generation, 2);
});

test('a receipt confirmed only after rebuild settles the old receipt and leaves gen2 empty', async () => {
  const sched = new ManualScheduler(0);
  const delivery = new ManualDelivery();
  const gates = [];
  /** @type {Array<object>} */
  const receiptEvents = [];

  const manager = new QueueManager({
    graceMs: 100,
    scheduler: sched,
    delivery,
    receiptAdapter: {
      confirm(message) {
        const gate = deferred();
        gates.push({ message, resolve: gate.resolve });
        return gate.promise;
      },
    },
  });
  manager.on('publish:receipt', (event) => receiptEvents.push(event));

  const q1 = manager.createQueue('late-receipt');
  const r1 = q1.publish('old-message');
  q1.subscribe({ id: 'c' });
  // Leave without awaiting the routed ack (manual delivery holds it).
  const unsubAck = q1.unsubscribe('c');

  sched.advance(100); // gen1 closed
  const q2 = manager.createQueue('late-receipt'); // immediate rebuild
  q2.publish('new-message');

  // Old adapter confirms now, after the rebuild exists.
  gates[0].resolve({ acked: 'gen1-adapter' });
  await tick();
  delivery.flush(); // release unsub + reclaim + old receipt callbacks
  await tick();

  const oldAck = await r1.confirmation;
  assert.deepEqual(oldAck, { acked: 'gen1-adapter' });
  assert.equal(receiptEvents.length, 1);
  assert.equal(receiptEvents[0].generation, 1);
  assert.equal(receiptEvents[0].messageId, 'late-receipt#1:msg-1');

  await unsubAck;

  // Gen2 accepted exactly one message and has no late gen1 artifacts.
  assert.equal(q2.snapshot().backlogLength, 1);
  const got = await q2.get();
  assert.equal(got.message.payload, 'new-message');
  assert.equal(got.message.generation, 2);
  assert.equal(q1.backlog.length, 1);
  assert.equal(q1.backlog[0].payload, 'old-message');
});
