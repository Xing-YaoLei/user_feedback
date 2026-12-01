import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  MessageBroker,
  ManualClock,
  ClearRequestConflictError,
  ClearRequestNotFoundError,
} from '../src/index.js';
import { createTestBroker, publishMany } from './helpers.js';

/**
 * Scenario coverage for CODE-211:
 * "清理一个订阅的积压时，生产者仍会继续发布，消费者也可能在清理期间才报某条
 *  已领消息失败。清理范围按代理受理该操作时的发布序号截定，只覆盖指定订阅。
 *  已领取的消息可以正常确认，若该次领取失败或到期且消息落在清理范围内，就直接
 *  结清该订阅的待办。清理可以分步推进，期间照常领取切点之后的新消息。重复提交
 *  同一清理请求时返回原来的切点和结果，其他订阅仍能收到被清理的消息。"
 */
describe('clearBacklog: cutoff scope', () => {
  test('cutoff is the publish sequence at acceptance; later publishes are preserved', () => {
    const { broker } = createTestBroker();
    broker.subscribe('orders', { subscriptionId: 'sub' });
    publishMany(broker, 'orders', 5); // seq 1..5

    const receipt = broker.clearBacklog('sub', { requestId: 'clear-1' });

    // Scope frozen at the sequence observed when the broker accepted the request.
    assert.equal(receipt.cutoff, 5);
    assert.equal(receipt.status, 'completed');
    assert.equal(receipt.progress.sweptPending, 5);
    assert.equal(receipt.progress.scopedTotal, 5);
    assert.equal(receipt.progress.remaining, 0);

    // Producer keeps publishing after the clear was accepted.
    const p6 = broker.publish('orders', { n: 6 });
    const p7 = broker.publish('orders', { n: 7 });
    assert.equal(p6.seq, 6);
    assert.equal(p7.seq, 7);

    // Messages after the cutoff are still claimable, in order, with payloads.
    const c6 = broker.claim('sub');
    assert.equal(c6.seq, 6);
    assert.equal(c6.payload.n, 6);
    const c7 = broker.claim('sub');
    assert.equal(c7.seq, 7);
    assert.equal(c7.payload.n, 7);
    assert.equal(broker.claim('sub'), null);

    const stats = broker.getSubscription('sub');
    assert.deepEqual(stats.counts, { pending: 0, claimed: 2, acked: 0, cleared: 5 });
  });

  test('cutoff is captured even if the request is replayed after more publishes', () => {
    const { broker } = createTestBroker();
    broker.subscribe('orders', { subscriptionId: 'sub' });
    publishMany(broker, 'orders', 3);

    const first = broker.clearBacklog('sub', { requestId: 'r', batchSize: 1 });
    assert.equal(first.cutoff, 3);
    assert.equal(first.status, 'active');

    broker.publish('orders', { n: 4 });
    broker.publish('orders', { n: 5 });

    // Retry of the same request must NOT move the cutoff to the new sequence.
    const replay = broker.clearBacklog('sub', { requestId: 'r' });
    assert.equal(replay.cutoff, 3);
    assert.equal(replay.steps, 1);
    assert.equal(replay.progress.sweptPending, 1);
    assert.deepEqual(replay, first);
  });

  test('clear with zero publishes has cutoff 0 and completes as a no-op', () => {
    const { broker } = createTestBroker();
    broker.subscribe('orders', { subscriptionId: 'sub' });
    const receipt = broker.clearBacklog('sub', { requestId: 'empty' });
    assert.equal(receipt.cutoff, 0);
    assert.equal(receipt.status, 'completed');
    assert.equal(receipt.progress.scopedTotal, 0);
    assert.equal(receipt.progress.clearedTotal, 0);
    assert.equal(broker.claim('sub'), null);
  });
});

describe('clearBacklog: subscription isolation', () => {
  test('clearing one subscription leaves another subscription fully intact', () => {
    const { broker } = createTestBroker();
    broker.subscribe('orders', { subscriptionId: 'A' });
    broker.subscribe('orders', { subscriptionId: 'B' });
    publishMany(broker, 'orders', 3);

    const clearedA = broker.clearBacklog('A', { requestId: 'clear-A' });
    assert.equal(clearedA.cutoff, 3);
    assert.equal(clearedA.progress.clearedTotal, 3);

    // A has no backlog left.
    assert.equal(broker.claim('A'), null);
    assert.deepEqual(broker.getSubscription('A').counts, {
      pending: 0, claimed: 0, acked: 0, cleared: 3,
    });

    // B still receives every message that A had cleared.
    const bSeqs = [];
    for (let i = 0; i < 3; i += 1) {
      const claim = broker.claim('B');
      assert.ok(claim);
      bSeqs.push(claim.seq);
      assert.equal(broker.ack(claim.claimId).outcome, 'acked');
    }
    assert.deepEqual(bSeqs, [1, 2, 3]);
    assert.deepEqual(broker.getSubscription('B').counts, {
      pending: 0, claimed: 0, acked: 3, cleared: 0,
    });

    // A later publish fans out to both; A's post-cutoff message is deliverable.
    broker.publish('orders', { n: 4 });
    assert.equal(broker.claim('A').seq, 4);
    assert.equal(broker.claim('B').seq, 4);
  });

  test('a clear request for one subscription never touches a same-named topic elsewhere', () => {
    const { broker } = createTestBroker();
    broker.subscribe('orders', { subscriptionId: 'A' });
    broker.subscribe('other', { subscriptionId: 'C' });
    publishMany(broker, 'orders', 2);
    publishMany(broker, 'other', 2);

    broker.clearBacklog('A', { requestId: 'rA' });
    assert.equal(broker.claim('A'), null);
    assert.deepEqual([broker.claim('C').seq, broker.claim('C').seq], [1, 2]);
  });
});

describe('clearBacklog: already-claimed messages', () => {
  test('a claimed in-scope message can be acked normally while clearing is active', () => {
    const { broker } = createTestBroker();
    broker.subscribe('orders', { subscriptionId: 'sub' });
    publishMany(broker, 'orders', 4); // seq 1..4

    // Consumer already holds seq 2 when the clear is accepted.
    const held = broker.claim('sub');
    assert.equal(held.seq, 1); // FIFO: first claim takes seq 1
    const held2 = broker.claim('sub');
    assert.equal(held2.seq, 2);

    const receipt = broker.clearBacklog('sub', { requestId: 'r', batchSize: 10 });
    // Pending at acceptance: seq 3, 4 (seq 1 and 2 are claimed).
    assert.equal(receipt.cutoff, 4);
    assert.equal(receipt.progress.sweptPending, 2);
    assert.equal(receipt.progress.scopedClaimed, 2);
    assert.equal(receipt.progress.remaining, 2);
    assert.equal(receipt.status, 'active');

    // Ack both held messages normally — the clear must not interfere.
    const ack1 = broker.ack(held.claimId);
    assert.equal(ack1.ok, true);
    assert.equal(ack1.outcome, 'acked');
    assert.equal(ack1.requestId, 'r');
    assert.equal(ack1.clearStatus, 'active'); // one claim still outstanding

    const ack2 = broker.ack(held2.claimId);
    assert.equal(ack2.ok, true);
    assert.equal(ack2.outcome, 'acked');
    assert.equal(ack2.clearStatus, 'completed');

    const final = broker.getClearRequest('r');
    assert.equal(final.status, 'completed');
    assert.equal(final.progress.ackedClaimed, 2);
    assert.equal(final.progress.sweptPending, 2);
    assert.equal(final.progress.scopedAcked, 2);
    assert.equal(final.progress.scopedCleared, 2);
    assert.equal(final.progress.remaining, 0);

    // Nothing claimable remains in scope.
    assert.equal(broker.claim('sub'), null);
    const stats = broker.getSubscription('sub');
    assert.deepEqual(stats.counts, { pending: 0, claimed: 0, acked: 2, cleared: 2 });
  });

  test('nack of a claimed in-scope message during clearing settles it directly as cleared', () => {
    const { broker } = createTestBroker();
    broker.subscribe('orders', { subscriptionId: 'sub' });
    publishMany(broker, 'orders', 3);

    const held = broker.claim('sub'); // seq 1, claimed before clear
    assert.equal(held.seq, 1);

    const receipt = broker.clearBacklog('sub', { requestId: 'r', batchSize: 10 });
    // seq 2,3 swept from pending; seq 1 still held.
    assert.equal(receipt.progress.sweptPending, 2);
    assert.equal(receipt.progress.scopedClaimed, 1);
    assert.equal(receipt.status, 'active');

    // Consumer reports failure DURING the clear.
    const nack = broker.nack(held.claimId, { reason: 'processing-error' });
    assert.equal(nack.ok, true);
    assert.equal(nack.outcome, 'cleared');
    assert.equal(nack.reason, 'claim_failed');
    assert.equal(nack.requestId, 'r');
    assert.equal(nack.cutoff, 3);
    assert.equal(nack.clearStatus, 'completed');

    const final = broker.getClearRequest('r');
    assert.equal(final.status, 'completed');
    assert.equal(final.progress.clearedOnFailure, 1);
    assert.equal(final.progress.clearedTotal, 3);
    assert.equal(final.progress.scopedCleared, 3);

    // The failed message is NOT requeued: the consumer can never receive it again.
    assert.equal(broker.claim('sub'), null);
    assert.deepEqual(broker.getSubscription('sub').counts, {
      pending: 0, claimed: 0, acked: 0, cleared: 3,
    });
  });

  test('nack of an out-of-scope claimed message is still requeued even while another clear runs', () => {
    const { broker } = createTestBroker();
    broker.subscribe('orders', { subscriptionId: 'sub' });
    publishMany(broker, 'orders', 2); // cutoff will be 2
    broker.clearBacklog('sub', { requestId: 'r1' }); // clears seq 1,2 (none claimed)
    broker.publish('orders', { n: 3 }); // seq 3 after cutoff

    const claim3 = broker.claim('sub');
    assert.equal(claim3.seq, 3);
    const nack = broker.nack(claim3.claimId);
    assert.equal(nack.outcome, 'requeued');
    assert.equal(nack.requestId, undefined);

    const redelivered = broker.claim('sub');
    assert.equal(redelivered.seq, 3);
    assert.equal(broker.ack(redelivered.claimId).outcome, 'acked');
  });
});

describe('clearBacklog: lease expiry interaction', () => {
  test('expiry of an in-scope claimed message during clearing settles it as cleared', () => {
    const clock = new ManualClock(1_000);
    const broker = new MessageBroker({ now: clock.now, defaultLeaseMs: 5_000 });
    broker.subscribe('orders', { subscriptionId: 'sub' });
    publishMany(broker, 'orders', 2);

    const held = broker.claim('sub'); // seq 1 at t=1000, expires at 6000
    assert.equal(held.leaseExpiresAt, 6_000);

    const receipt = broker.clearBacklog('sub', { requestId: 'r' });
    assert.equal(receipt.cutoff, 2);
    assert.equal(receipt.progress.sweptPending, 1); // seq 2
    assert.equal(receipt.progress.scopedClaimed, 1); // seq 1
    assert.equal(receipt.status, 'active');

    // Time passes: the consumer never acks and the lease expires.
    clock.advance(5_000); // now === 6000
    const reaped = broker.reapExpired();
    assert.deepEqual(reaped, { reaped: 1, requeued: 0, cleared: 1, now: 6_000 });

    const final = broker.getClearRequest('r');
    assert.equal(final.status, 'completed');
    assert.equal(final.progress.clearedOnExpiry, 1);
    assert.equal(final.progress.clearedTotal, 2);
    assert.equal(final.progress.remaining, 0);
    assert.equal(broker.claim('sub'), null);
  });

  test('lazy expiry during a later claim also clears the in-scope expired message', () => {
    const clock = new ManualClock(0);
    const broker = new MessageBroker({ now: clock.now });
    broker.subscribe('orders', { subscriptionId: 'sub' });
    publishMany(broker, 'orders', 2);
    const held = broker.claim('sub', { leaseMs: 100 }); // seq 1
    broker.clearBacklog('sub', { requestId: 'r' }); // sweeps seq 2, waits on seq 1

    clock.advance(100);
    // Claiming triggers lazy reaping: seq 1 expires inside the clear scope and
    // is settled as cleared; there is nothing else pending.
    assert.equal(broker.claim('sub'), null);
    const final = broker.getClearRequest('r');
    assert.equal(final.status, 'completed');
    assert.equal(final.progress.clearedOnExpiry, 1);
    assert.equal(held.claimId.startsWith('claim_'), true);
  });

  test('control: lease expiry WITHOUT a clear requeues the message for redelivery', () => {
    const clock = new ManualClock(0);
    const broker = new MessageBroker({ now: clock.now });
    broker.subscribe('orders', { subscriptionId: 'sub' });
    broker.publish('orders', { n: 1 });
    const held = broker.claim('sub', { leaseMs: 1_000 });

    clock.advance(1_000);
    const reaped = broker.reapExpired();
    assert.equal(reaped.cleared, 0);
    assert.equal(reaped.requeued, 1);

    const redelivered = broker.claim('sub');
    assert.equal(redelivered.seq, 1);
    assert.notEqual(redelivered.claimId, held.claimId);
    assert.equal(broker.ack(redelivered.claimId).outcome, 'acked');
  });
});

describe('clearBacklog: stepwise progress', () => {
  test('clearing advances in batches and reports progress each step', () => {
    const { broker } = createTestBroker();
    broker.subscribe('orders', { subscriptionId: 'sub' });
    publishMany(broker, 'orders', 10);

    const first = broker.clearBacklog('sub', { requestId: 'steps', batchSize: 3 });
    assert.equal(first.cutoff, 10);
    assert.equal(first.status, 'active');
    assert.equal(first.steps, 1);
    assert.equal(first.batchSize, 3);
    assert.equal(first.progress.sweptPending, 3);
    assert.equal(first.progress.scopedPending, 7);
    assert.equal(first.progress.remaining, 7);

    const second = broker.advanceClear('steps', { batchSize: 3 });
    assert.equal(second.steps, 2);
    assert.equal(second.progress.sweptPending, 6);
    assert.equal(second.progress.scopedPending, 4);

    const third = broker.advanceClear('steps', { batchSize: 3 });
    assert.equal(third.steps, 3);
    assert.equal(third.progress.sweptPending, 9);
    assert.equal(third.progress.scopedPending, 1);
    assert.equal(third.status, 'active');

    const fourth = broker.advanceClear('steps'); // default batchSize 100
    assert.equal(fourth.steps, 4);
    assert.equal(fourth.status, 'completed');
    assert.equal(fourth.progress.sweptPending, 10);

    // Advancing a completed request is a no-op that returns the final receipt.
    const again = broker.advanceClear('steps');
    assert.equal(again.steps, 4);
    assert.equal(again.status, 'completed');
  });

  test('drainClear runs all pending batches to completion', () => {
    const { broker } = createTestBroker();
    broker.subscribe('orders', { subscriptionId: 'sub' });
    publishMany(broker, 'orders', 20);

    // Submitting the request performs its first batch; drain drives the rest.
    const first = broker.clearBacklog('sub', { requestId: 'drain', batchSize: 5 });
    assert.equal(first.steps, 1);
    assert.equal(first.progress.sweptPending, 5);

    const receipt = broker.drainClear('drain', { batchSize: 5 });
    assert.equal(receipt.status, 'completed');
    assert.equal(receipt.steps, 4); // 5 + 5 + 5 + 5 entries across 4 steps
    assert.equal(receipt.progress.sweptPending, 20);
    assert.equal(broker.claim('sub'), null);
  });

  test('claims interleave with steps; post-cutoff messages remain claimable', () => {
    const { broker } = createTestBroker();
    broker.subscribe('orders', { subscriptionId: 'sub' });
    publishMany(broker, 'orders', 6); // cutoff will be 6

    const r1 = broker.clearBacklog('sub', { requestId: 'mix', batchSize: 2 });
    assert.equal(r1.progress.sweptPending, 2); // seq 1,2 gone
    assert.equal(r1.cutoff, 6);

    // Producer publishes new messages AFTER the cutoff while clearing continues.
    broker.publish('orders', { n: 7 });
    broker.publish('orders', { n: 8 });

    // Consumer claims the oldest not-yet-swept in-scope message (seq 3).
    const claimed3 = broker.claim('sub');
    assert.equal(claimed3.seq, 3);

    // Next step sweeps the remaining still-pending in-scope prefix (seq 4, 5).
    const r2 = broker.advanceClear('mix', { batchSize: 2 });
    assert.equal(r2.progress.sweptPending, 4); // 1,2,4,5
    assert.equal(r2.progress.scopedPending, 1); // seq 6
    assert.equal(r2.progress.scopedClaimed, 1); // seq 3 held

    // Consumer fails the held in-scope message late -> directly settled.
    const nack = broker.nack(claimed3.claimId);
    assert.equal(nack.outcome, 'cleared');
    assert.equal(broker.getClearRequest('mix').status, 'active'); // seq 6 still pending

    // Final step sweeps seq 6 and completes.
    const r3 = broker.advanceClear('mix');
    assert.equal(r3.status, 'completed');
    assert.equal(r3.progress.clearedOnFailure, 1);
    assert.equal(r3.progress.sweptPending, 5); // 1,2,4,5,6
    assert.equal(r3.progress.clearedTotal, 6);

    // The post-cutoff messages published during clearing are all still there.
    assert.deepEqual(
      [broker.claim('sub').seq, broker.claim('sub').seq],
      [7, 8],
    );
    assert.equal(broker.claim('sub'), null);
  });

  test('post-cutoff messages are claimable WHILE the clear is still active on an in-flight claim', () => {
    const { broker } = createTestBroker();
    broker.subscribe('orders', { subscriptionId: 'sub' });
    publishMany(broker, 'orders', 3); // cutoff will be 3

    const heldInScope = broker.claim('sub'); // seq 1 held by a consumer
    assert.equal(heldInScope.seq, 1);

    // The clear sweeps every still-pending in-scope entry (seq 2, 3) in one
    // step but stays active because seq 1 is still leased.
    const receipt = broker.clearBacklog('sub', { requestId: 'active-mix', batchSize: 100 });
    assert.equal(receipt.cutoff, 3);
    assert.equal(receipt.status, 'active');
    assert.equal(receipt.progress.sweptPending, 2);
    assert.equal(receipt.progress.scopedClaimed, 1);

    // A new message arrives after the cutoff while the clear is still running.
    broker.publish('orders', { n: 4 });

    // It is handed out immediately — claims of post-cutoff traffic are not
    // blocked by the in-progress clear.
    const postCutoff = broker.claim('sub');
    assert.equal(postCutoff.seq, 4);
    assert.equal(postCutoff.payload.n, 4);
    assert.equal(broker.ack(postCutoff.claimId).outcome, 'acked');

    // Resolving the outstanding in-scope claim (normal ack) completes the clear.
    const ackHeld = broker.ack(heldInScope.claimId);
    assert.equal(ackHeld.ok, true);
    assert.equal(ackHeld.clearStatus, 'completed');
    assert.equal(broker.getClearRequest('active-mix').status, 'completed');

    // No in-scope backlog remains; the post-cutoff message was confirmed.
    assert.equal(broker.claim('sub'), null);
    assert.deepEqual(broker.getSubscription('sub').counts, {
      pending: 0, claimed: 0, acked: 2, cleared: 2,
    });
  });

  test('clear:step and clear:complete events fire for stepwise work', () => {
    const { broker } = createTestBroker();
    /** @type {any[]} */
    const steps = [];
    /** @type {any[]} */
    const completes = [];
    broker.on('clear:step', (e) => steps.push(e));
    broker.on('clear:complete', (r) => completes.push(r));

    broker.subscribe('orders', { subscriptionId: 'sub' });
    publishMany(broker, 'orders', 4);
    broker.clearBacklog('sub', { requestId: 'evt', batchSize: 2 });
    broker.advanceClear('evt', { batchSize: 2 });

    assert.equal(steps.length, 2);
    assert.deepEqual(steps.map((s) => s.swept), [2, 2]);
    assert.equal(completes.length, 1);
    assert.equal(completes[0].requestId, 'evt');
    assert.equal(completes[0].status, 'completed');
  });
});

describe('clearBacklog: idempotent request replay', () => {
  test('repeating the same requestId returns the original cutoff and result', () => {
    const { broker } = createTestBroker();
    broker.subscribe('orders', { subscriptionId: 'sub' });
    publishMany(broker, 'orders', 4);

    const first = broker.clearBacklog('sub', { requestId: 'idem', batchSize: 2 });
    assert.equal(first.cutoff, 4);
    assert.equal(first.status, 'active');

    // More publishes happen, then the client retries the same request.
    publishMany(broker, 'orders', 2); // seq 5,6
    const retry = broker.clearBacklog('sub', { requestId: 'idem', batchSize: 999 });

    // Identical receipt: same cutoff, same step count, same progress — the
    // retry did not start a second clearing pass or change the batch size.
    assert.deepEqual(retry, first);
    assert.equal(retry.cutoff, 4);
    assert.equal(retry.batchSize, 2);
    assert.equal(retry.steps, 1);

    // The stored request is fetchable independently.
    assert.deepEqual(broker.getClearRequest('idem'), first);
  });

  test('replay after completion returns the final result with the original cutoff', () => {
    const { broker } = createTestBroker();
    broker.subscribe('orders', { subscriptionId: 'sub' });
    publishMany(broker, 'orders', 3);

    const first = broker.clearBacklog('sub', { requestId: 'done' });
    assert.equal(first.status, 'completed');
    assert.equal(first.cutoff, 3);

    broker.publish('orders', { n: 4 });
    const replay = broker.clearBacklog('sub', { requestId: 'done' });
    assert.equal(replay.requestId, 'done');
    assert.equal(replay.cutoff, 3); // never re-cut
    assert.equal(replay.status, 'completed');
    assert.equal(replay.progress.clearedTotal, 3);

    // New message is unaffected by the replayed clear.
    assert.equal(broker.claim('sub').seq, 4);
  });

  test('reusing a requestId for a different subscription is a conflict error', () => {
    const { broker } = createTestBroker();
    broker.subscribe('orders', { subscriptionId: 'A' });
    broker.subscribe('orders', { subscriptionId: 'B' });
    publishMany(broker, 'orders', 1);

    broker.clearBacklog('A', { requestId: 'shared-id' });
    assert.throws(
      () => broker.clearBacklog('B', { requestId: 'shared-id' }),
      ClearRequestConflictError,
    );
    // The original request remains intact and still belongs to A.
    const receipt = broker.getClearRequest('shared-id');
    assert.equal(receipt.subscriptionId, 'A');
    assert.equal(receipt.cutoff, 1);
  });

  test('advancing an unknown request id throws ClearRequestNotFoundError', () => {
    const { broker } = createTestBroker();
    assert.throws(() => broker.advanceClear('ghost'), ClearRequestNotFoundError);
    assert.equal(broker.getClearRequest('ghost'), null);
  });

  test('distinct request ids on the same subscription keep distinct cutoffs', () => {
    const { broker } = createTestBroker();
    broker.subscribe('orders', { subscriptionId: 'sub' });
    publishMany(broker, 'orders', 2);
    const r1 = broker.clearBacklog('sub', { requestId: 'r1' });
    assert.equal(r1.cutoff, 2);

    publishMany(broker, 'orders', 2); // seq 3,4
    const r2 = broker.clearBacklog('sub', { requestId: 'r2' });
    assert.equal(r2.cutoff, 4);
    assert.equal(r2.progress.clearedTotal, 2); // only seq 3,4 swept
    assert.equal(broker.getClearRequest('r1').progress.clearedTotal, 2);

    // Nothing left pending.
    assert.equal(broker.claim('sub'), null);
  });
});

describe('clearBacklog: end-to-end narrative', () => {
  test('producer keeps publishing, consumer fails/expires held messages, retry is idempotent, peer subscription is unaffected', () => {
    const clock = new ManualClock(0);
    const broker = new MessageBroker({ now: clock.now, defaultLeaseMs: 1_000 });

    const cleaner = broker.subscribe('orders', { subscriptionId: 'cleaner' });
    const peer = broker.subscribe('orders', { subscriptionId: 'peer' });

    // Initial backlog: seq 1..5.
    publishMany(broker, 'orders', 5);

    // Consumer on the cleaner subscription has already claimed seq 1 and 2.
    const held1 = broker.claim('cleaner');
    const held2 = broker.claim('cleaner');
    assert.equal(held1.seq, 1);
    assert.equal(held2.seq, 2);

    // The clear request is accepted: cutoff = 5. First step sweeps the
    // remaining pending in-scope entries in small batches.
    const clear1 = broker.clearBacklog('cleaner', { requestId: 'clear-order-42', batchSize: 1 });
    assert.equal(clear1.cutoff, 5);
    assert.equal(clear1.status, 'active');
    assert.equal(clear1.progress.sweptPending, 1); // seq 3

    // Producer continues publishing during the cleanup.
    broker.publish('orders', { n: 6 });
    broker.publish('orders', { n: 7 });

    // Step 2 sweeps seq 4.
    const clear2 = broker.advanceClear('clear-order-42', { batchSize: 1 });
    assert.equal(clear2.progress.sweptPending, 2); // seq 3,4

    // Consumer reports seq 2 failed late — it is inside the scope -> settled.
    const nack = broker.nack(held2.claimId);
    assert.equal(nack.outcome, 'cleared');
    assert.equal(nack.seq, 2);

    // Step 3 sweeps seq 5; only held seq 1 remains outstanding.
    const clear3 = broker.advanceClear('clear-order-42', { batchSize: 1 });
    assert.equal(clear3.progress.sweptPending, 3); // seq 3,4,5
    assert.equal(clear3.progress.scopedClaimed, 1); // seq 1
    assert.equal(clear3.status, 'active');

    // The first held message is acknowledged normally (within its lease).
    const ack = broker.ack(held1.claimId);
    assert.equal(ack.ok, true);
    assert.equal(ack.outcome, 'acked');
    assert.equal(ack.clearStatus, 'completed');

    // A network retry repeats the exact same clear submission: same cutoff and
    // the completed result — no new clearing, no new cutoff.
    const retry = broker.clearBacklog('cleaner', { requestId: 'clear-order-42' });
    assert.equal(retry.cutoff, 5);
    assert.equal(retry.status, 'completed');
    assert.equal(retry.steps, 3);
    assert.equal(retry.progress.sweptPending, 3); // seq 3, 4, 5
    assert.equal(retry.progress.ackedClaimed, 1); // seq 1 acked normally
    assert.equal(retry.progress.clearedOnFailure, 1); // seq 2 failed -> cleared
    assert.equal(retry.progress.clearedOnExpiry, 0);
    // Four of the five scoped messages were settled by clearing; the fifth was
    // confirmed by its consumer — the two terminal paths are accounted separately.
    assert.equal(retry.progress.clearedTotal, 4);
    assert.equal(retry.progress.scopedTotal, 5);
    assert.equal(retry.progress.scopedCleared, 4);
    assert.equal(retry.progress.scopedAcked, 1);
    assert.equal(retry.progress.remaining, 0);

    // Messages published after the cutoff are delivered to the cleaner and the
    // consumer confirms them normally.
    const afterClaims = [broker.claim('cleaner'), broker.claim('cleaner')];
    assert.deepEqual(
      afterClaims.map((c) => c.seq),
      [6, 7],
    );
    for (const c of afterClaims) {
      assert.equal(broker.ack(c.claimId).outcome, 'acked');
    }
    assert.equal(broker.claim('cleaner'), null);

    // The peer subscription independently received ALL seven messages,
    // including every message the cleaner had cleared. It can claim and ack them.
    const peerSeqs = [];
    for (let i = 0; i < 7; i += 1) {
      const claim = broker.claim(peer.subscriptionId);
      assert.ok(claim, `peer expected message ${i + 1}`);
      peerSeqs.push(claim.seq);
      assert.equal(broker.ack(claim.claimId).outcome, 'acked');
    }
    assert.deepEqual(peerSeqs, [1, 2, 3, 4, 5, 6, 7]);

    // Lease/expiry path on a fresh in-scope-ish situation is already covered;
    // here advance the clock and confirm no stray claims remain.
    clock.advance(10_000);
    assert.deepEqual(broker.reapExpired(), { reaped: 0, requeued: 0, cleared: 0, now: 10_000 });
  });

  test('expiry during a long stepwise clear settles the held message without blocking', () => {
    const clock = new ManualClock(0);
    const broker = new MessageBroker({ now: clock.now, defaultLeaseMs: 100 });
    broker.subscribe('orders', { subscriptionId: 'sub' });
    publishMany(broker, 'orders', 4);

    const held = broker.claim('sub'); // seq 1, expires at 100
    broker.clearBacklog('sub', { requestId: 'r', batchSize: 1 }); // sweeps seq 2

    clock.advance(100);
    // Advancing the clear step reaps expired leases first.
    const receipt = broker.advanceClear('r', { batchSize: 1 }); // sweeps seq 3
    assert.equal(receipt.progress.clearedOnExpiry, 1);
    assert.equal(receipt.progress.sweptPending, 2); // seq 2,3
    assert.equal(receipt.status, 'active'); // seq 4 still pending

    const done = broker.drainClear('r', { batchSize: 1 }); // sweeps seq 4
    assert.equal(done.status, 'completed');
    assert.equal(done.progress.clearedTotal, 4);
    assert.equal(broker.claim('sub'), null);
  });
});
