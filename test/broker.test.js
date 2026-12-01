import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  MessageBroker,
  ManualClock,
  createBroker,
  EntryState,
  SubscriptionNotFoundError,
  ClaimNotFoundError,
  ClearRequestNotFoundError,
  ClearRequestConflictError,
  InvalidOptionError,
  InvalidTopicError,
} from '../src/index.js';
import { createTestBroker, publishMany } from './helpers.js';

describe('publish and subscribe', () => {
  test('publish assigns a monotonic per-topic sequence starting at 1', () => {
    const { broker } = createTestBroker();
    const p1 = broker.publish('orders', { id: 1 });
    const p2 = broker.publish('orders', { id: 2 });
    const p3 = broker.publish('orders');

    assert.equal(p1.seq, 1);
    assert.equal(p2.seq, 2);
    assert.equal(p3.seq, 3);
    assert.equal(p1.topic, 'orders');
    assert.match(p1.messageId, /^msg_\d+$/);
    assert.equal(p3.payload, undefined);

    const topics = broker.listTopics();
    assert.deepEqual(topics, [{ topic: 'orders', nextSeq: 3, messageCount: 3 }]);
  });

  test('sequence counters are independent per topic', () => {
    const { broker } = createTestBroker();
    broker.publish('orders');
    broker.publish('orders');
    const other = broker.publish('payments');
    assert.equal(other.seq, 1);
    assert.equal(broker.listTopics().find((t) => t.topic === 'orders').nextSeq, 2);
  });

  test('publish fans out to existing subscriptions on the topic only', () => {
    const { broker } = createTestBroker();
    const a = broker.subscribe('orders', { subscriptionId: 'a' });
    const pay = broker.subscribe('payments', { subscriptionId: 'pay' });
    broker.subscribe('orders', { subscriptionId: 'b' });

    publishMany(broker, 'orders', 2);
    broker.publish('payments', { x: 1 });

    assert.equal(broker.claim('a').seq, 1);
    assert.equal(broker.claim('a').seq, 2);
    assert.equal(broker.claim('a'), null);
    assert.equal(broker.claim('b').seq, 1);
    assert.equal(broker.claim('pay').seq, 1);
    assert.ok(a.subscriptionId && pay.subscriptionId);
  });

  test('a subscription created after publishes does not receive history', () => {
    const { broker } = createTestBroker();
    publishMany(broker, 'orders', 3);
    const late = broker.subscribe('orders', { subscriptionId: 'late' });
    broker.publish('orders', { n: 4 });

    const first = broker.claim(late.subscriptionId);
    assert.equal(first.seq, 4);
    assert.equal(broker.claim(late.subscriptionId), null);
  });

  test('rejects invalid topic and duplicate subscription ids', () => {
    const { broker } = createTestBroker();
    assert.throws(() => broker.publish('   '), InvalidTopicError);
    assert.throws(() => broker.publish(42), InvalidTopicError);
    broker.subscribe('orders', { subscriptionId: 'dup' });
    assert.throws(
      () => broker.subscribe('orders', { subscriptionId: 'dup' }),
      /already exists/,
    );
  });

  test('createBroker factory constructs a MessageBroker', () => {
    const broker = createBroker({ defaultLeaseMs: 1000 });
    assert.ok(broker instanceof MessageBroker);
    broker.subscribe('orders', { subscriptionId: 's' });
    broker.publish('orders', { ok: true });
    const claim = broker.claim('s');
    assert.equal(claim.seq, 1);
    assert.equal(claim.leaseMs, 1000);
  });

  test('claim on an unknown subscription throws even via a factory broker', () => {
    const broker = createBroker();
    assert.throws(() => broker.claim('missing'), SubscriptionNotFoundError);
  });

  test('EntryState constants describe the lifecycle', () => {
    assert.deepEqual(Object.keys(EntryState).sort(), ['ACKED', 'CLAIMED', 'CLEARED', 'PENDING']);
  });
});

describe('claim, ack and nack', () => {
  test('claim returns oldest pending message in FIFO seq order with a lease', () => {
    const clock = new ManualClock(5_000);
    const broker = new MessageBroker({ now: clock.now, defaultLeaseMs: 10_000 });
    const sub = broker.subscribe('orders', { subscriptionId: 's' });
    publishMany(broker, 'orders', 3);

    const c1 = broker.claim('s');
    assert.equal(c1.seq, 1);
    assert.equal(c1.payload.n, 1);
    assert.match(c1.claimId, /^claim_\d+$/);
    assert.equal(c1.claimedAt, 5_000);
    assert.equal(c1.leaseMs, 10_000);
    assert.equal(c1.leaseExpiresAt, 15_000);

    const c2 = broker.claim('s', { leaseMs: 100 });
    assert.equal(c2.seq, 2);
    assert.equal(c2.leaseExpiresAt, 5_100);

    assert.equal(broker.claim('s').seq, 3);
    assert.equal(broker.claim('s'), null);
  });

  test('custom claimId is honored and collisions are rejected', () => {
    const { broker } = createTestBroker();
    broker.subscribe('orders', { subscriptionId: 's' });
    broker.publish('orders');
    const claim = broker.claim('s', { claimId: 'token-xyz' });
    assert.equal(claim.claimId, 'token-xyz');
    broker.publish('orders');
    assert.throws(() => broker.claim('s', { claimId: 'token-xyz' }), /already in use/);
  });

  test('ack confirms a claimed message and removes it from the queue state', () => {
    const { broker } = createTestBroker();
    broker.subscribe('orders', { subscriptionId: 's' });
    publishMany(broker, 'orders', 2);
    const claim = broker.claim('s');

    const result = broker.ack(claim.claimId);
    assert.deepEqual(
      { ok: result.ok, outcome: result.outcome, seq: result.seq },
      { ok: true, outcome: 'acked', seq: 1 },
    );

    const stats = broker.getSubscription('s');
    assert.deepEqual(stats.counts, { pending: 1, claimed: 0, acked: 1, cleared: 0 });
    assert.deepEqual(stats.pendingSeqs, [2]);

    // The same token cannot be acked twice.
    assert.throws(() => broker.ack(claim.claimId), ClaimNotFoundError);
    assert.throws(() => broker.ack('nope'), ClaimNotFoundError);
  });

  test('nack outside any clear scope requeues the message for redelivery', () => {
    const { broker } = createTestBroker();
    broker.subscribe('orders', { subscriptionId: 's' });
    publishMany(broker, 'orders', 2);
    const claim1 = broker.claim('s'); // seq 1
    const claim2 = broker.claim('s'); // seq 2

    const nack = broker.nack(claim1.claimId);
    assert.equal(nack.outcome, 'requeued');
    assert.equal(nack.ok, true);

    const stats = broker.getSubscription('s');
    assert.deepEqual(stats.counts, { pending: 1, claimed: 1, acked: 0, cleared: 0 });
    // Requeued seq 1 is the oldest again and is delivered before seq 2.
    const redelivered = broker.claim('s');
    assert.equal(redelivered.seq, 1);
    assert.notEqual(redelivered.claimId, claim1.claimId);

    // seq 2 is still held by claim2 and can be acked normally.
    assert.equal(broker.ack(claim2.claimId).outcome, 'acked');
    assert.equal(broker.ack(redelivered.claimId).outcome, 'acked');
    assert.equal(broker.claim('s'), null);
  });

  test('invalid lease options and unknown subscriptions throw typed errors', () => {
    const { broker } = createTestBroker();
    broker.subscribe('orders', { subscriptionId: 's' });
    broker.publish('orders');
    assert.throws(() => broker.claim('s', { leaseMs: 0 }), InvalidOptionError);
    assert.throws(() => broker.claim('s', { leaseMs: -5 }), InvalidOptionError);
    assert.throws(() => broker.claim('missing'), SubscriptionNotFoundError);
    assert.throws(() => broker.clearBacklog('missing'), SubscriptionNotFoundError);
    assert.throws(() => broker.advanceClear('nope'), ClearRequestNotFoundError);
  });
});

describe('lease expiry with the controllable clock', () => {
  test('a lease is live strictly before its deadline and expired at/after it', () => {
    const clock = new ManualClock(0);
    const broker = new MessageBroker({ now: clock.now });
    broker.subscribe('orders', { subscriptionId: 's' });
    broker.publish('orders');
    const claim = broker.claim('s', { leaseMs: 1_000 });
    assert.equal(claim.leaseExpiresAt, 1_000);

    clock.advance(999);
    assert.deepEqual(broker.reapExpired(), { reaped: 0, requeued: 0, cleared: 0, now: 999 });
    assert.equal(broker.getSubscription('s').counts.claimed, 1);

    clock.advance(1); // now === 1000 === leaseExpiresAt
    const reaped = broker.reapExpired();
    assert.equal(reaped.reaped, 1);
    assert.equal(reaped.requeued, 1);
    assert.equal(reaped.cleared, 0);

    // Expired claim was returned to pending and can be claimed again.
    const again = broker.claim('s');
    assert.equal(again.seq, 1);
    assert.notEqual(again.claimId, claim.claimId);
  });

  test('claim lazily reaps expired leases before handing out the next message', () => {
    const clock = new ManualClock(0);
    const broker = new MessageBroker({ now: clock.now });
    broker.subscribe('orders', { subscriptionId: 's' });
    publishMany(broker, 'orders', 2);
    const first = broker.claim('s', { leaseMs: 100 }); // seq 1
    // seq 2 stays pending; seq 1's lease expires.
    clock.advance(100);

    // This claim triggers reaping: seq 1 is requeued, then FIFO returns seq 1.
    const redelivered = broker.claim('s');
    assert.equal(redelivered.seq, 1);
    assert.notEqual(redelivered.claimId, first.claimId);
    assert.equal(broker.getSubscription('s').counts.claimed, 1);
  });

  test('reapExpired accepts an explicit now override', () => {
    const broker = new MessageBroker({ now: () => 0 });
    broker.subscribe('orders', { subscriptionId: 's' });
    broker.publish('orders');
    broker.claim('s', { leaseMs: 10 });
    const result = broker.reapExpired({ now: 10 });
    assert.equal(result.requeued, 1);
  });

  test('ack after lease expiry settles through the expiry path and does not confirm', () => {
    const clock = new ManualClock(0);
    const broker = new MessageBroker({ now: clock.now });
    broker.subscribe('orders', { subscriptionId: 's' });
    broker.publish('orders');
    const claim = broker.claim('s', { leaseMs: 100 });
    clock.advance(100);

    const result = broker.ack(claim.claimId);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'lease_expired');
    assert.equal(result.outcome, 'requeued');
    assert.equal(broker.getSubscription('s').counts.pending, 1);
  });
});

describe('inspection and events', () => {
  test('getSubscription exposes counts, pending seqs and active claims', () => {
    const { broker } = createTestBroker();
    broker.subscribe('orders', { subscriptionId: 's' });
    publishMany(broker, 'orders', 3);
    broker.claim('s'); // seq 1 claimed
    broker.claim('s').claimId; // seq 2 claimed (id ignored)
    broker.ack(broker.claim('s').claimId); // seq 3 claimed then acked

    const snap = broker.getSubscription('s');
    assert.equal(snap.subscriptionId, 's');
    assert.deepEqual(snap.counts, { pending: 0, claimed: 2, acked: 1, cleared: 0 });
    assert.deepEqual(snap.pendingSeqs, []);
    assert.deepEqual(snap.activeClaims.map((c) => c.seq).sort(), [1, 2]);
  });

  test('broker emits lifecycle events', () => {
    const { broker } = createTestBroker();
    /** @type {any[]} */
    const events = [];
    for (const name of ['publish', 'subscribe', 'claim', 'ack', 'nack', 'expire']) {
      broker.on(name, (payload) => events.push({ name, payload }));
    }
    broker.subscribe('orders', { subscriptionId: 's' });
    broker.publish('orders', { hello: true });
    const claim = broker.claim('s');
    broker.nack(claim.claimId); // no clear -> requeue
    const claim2 = broker.claim('s');
    broker.ack(claim2.claimId);

    const names = events.map((e) => e.name);
    assert.deepEqual(names, ['subscribe', 'publish', 'claim', 'nack', 'claim', 'ack']);
    const publishEvent = events.find((e) => e.name === 'publish');
    assert.equal(publishEvent.payload.seq, 1);
    assert.equal(publishEvent.payload.payload.hello, true);
    const nackEvent = events.find((e) => e.name === 'nack');
    assert.equal(nackEvent.payload.outcome, 'requeued');
  });

  test('ManualClock validates input and supports set/advance', () => {
    const clock = new ManualClock(10);
    assert.equal(clock.now(), 10);
    assert.equal(clock.advance(5), 15);
    assert.equal(clock.set(100), 100);
    assert.throws(() => new ManualClock(NaN), TypeError);
    assert.throws(() => clock.advance(NaN), TypeError);
  });
});
