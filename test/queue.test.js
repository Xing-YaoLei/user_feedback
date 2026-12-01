import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createQueue,
  createManualClock,
  compareReceipts,
  ERROR_CODES,
  QueueInputError,
} from '../src/index.js';

function setup({ start = 1_700_000_000_000, ids = null } = {}) {
  const clock = createManualClock(start);
  let counter = 0;
  const idFactory = ids ?? ((kind) => `${kind}-${++counter}`);
  const queue = createQueue({ now: clock.now, idFactory });
  return { queue, clock };
}

test('publishes a receipt and fans out to current subscriptions only', () => {
  const { queue } = setup();
  queue.subscribe('alice');

  const receipt = queue.publish({ title: 'draft' });

  assert.equal(receipt.version, 1);
  assert.equal(receipt.position, 1);
  assert.deepEqual(receipt.subscriptions, [
    { subscriptionId: 'alice', position: 1 },
  ]);

  queue.subscribe('bob');
  assert.equal(queue.claim('bob'), null, 'late subscriber does not receive prior messages');

  const claim = queue.claim('alice');
  assert.equal(claim.content.title, 'draft');
  assert.equal(claim.firstClaim, true);
});

test('a pre-claim correction keeps position and returns the next version', () => {
  const { queue } = setup();
  queue.subscribe('alice');
  queue.subscribe('bob');

  const published = queue.publish({ title: 'draft' });
  const corrected = queue.correct({
    publishReceipt: published,
    expectedVersion: 1,
    requestId: 'fix-1',
    content: { title: 'final', body: 'corrected' },
  });

  assert.equal(corrected.ok, true);
  assert.equal(corrected.previousVersion, 1);
  assert.equal(corrected.version, 2);
  assert.equal(corrected.position, published.position);
  assert.equal(corrected.messageId, published.messageId);

  const alice = queue.claim('alice');
  assert.equal(alice.position, published.position);
  assert.equal(alice.version, 2);
  assert.deepEqual(alice.content, { title: 'final', body: 'corrected' });

  const bob = queue.claim('bob');
  assert.equal(bob.version, 2);
  assert.deepEqual(bob.content, alice.content);
});

test('a chained correction uses expectedVersion and increments one version', () => {
  const { queue } = setup();
  queue.subscribe('s');

  const published = queue.publish('v1');
  const first = queue.correct({
    receipt: published.receiptId,
    expectedVersion: 1,
    requestId: 'fix-a',
    content: 'v2',
  });
  assert.equal(first.version, 2);

  const second = queue.correct({
    receipt: published.receiptId,
    expectedVersion: 2,
    requestId: 'fix-b',
    content: 'v3',
  });
  assert.equal(second.version, 3);
  assert.equal(queue.claim('s').content, 'v3');
});

test('the first successful claim freezes content for every subscription', () => {
  const { queue } = setup();
  queue.subscribe('alice');
  queue.subscribe('bob');
  const receipt = queue.publish({ title: 'draft' });

  const alice = queue.claim('alice');
  assert.equal(alice.version, 1);

  const late = queue.correct({
    publishReceipt: receipt,
    expectedVersion: 1,
    requestId: 'too-late',
    content: { title: 'amended' },
  });
  assert.equal(late.ok, false);
  assert.equal(late.code, ERROR_CODES.CONTENT_FROZEN);
  assert.equal(late.frozenVersion, 1);
  assert.equal(late.frozenBySubscriptionId, 'alice');

  // Bob's first claim still sees exactly the pre-freeze content.
  const bob = queue.claim('bob');
  assert.equal(bob.version, 1);
  assert.deepEqual(bob.content, alice.content);
  assert.equal(bob.firstClaim, false, 'freeze happened at the first claim');

  // Redelivery on either subscription also reuses the frozen body.
  queue.nack(bob);
  const bobAgain = queue.claim('bob');
  assert.deepEqual(bobAgain.content, alice.content);
  assert.equal(bobAgain.redelivery, true);
});

test('correction arriving before first claim wins the ordering race', () => {
  const { queue, clock } = setup();
  queue.subscribe('consumer');
  const published = queue.publish('before');

  // Both events use the very same injected wall-clock instant.
  clock.advance(1000);
  const correction = queue.correct({
    publishReceipt: published,
    expectedVersion: 1,
    requestId: 'race-1',
    content: 'after',
  });
  const claim = queue.claim('consumer');

  assert.equal(correction.at, claim.at, 'the wall clock alone cannot tell them apart');
  assert.equal(compareReceipts(correction, claim), -1);
  assert.equal(correction.ok, true);
  assert.ok(
    correction.sequence < claim.sequence,
    'correction receipt must be ordered before the claim receipt',
  );
  assert.equal(claim.content, 'after', 'consumer sees the correction that won the race');
});

test('first claim arriving before correction wins the ordering race', () => {
  const { queue, clock } = setup();
  queue.subscribe('consumer');
  const published = queue.publish('before');

  clock.advance(1000);
  const claim = queue.claim('consumer');
  const correction = queue.correct({
    publishReceipt: published,
    expectedVersion: 1,
    requestId: 'race-2',
    content: 'after',
  });

  assert.equal(claim.at, correction.at, 'the wall clock alone cannot tell them apart');
  assert.equal(compareReceipts(claim, correction), -1);
  assert.equal(claim.firstClaim, true);
  assert.equal(correction.ok, false);
  assert.equal(correction.code, ERROR_CODES.CONTENT_FROZEN);
  assert.ok(
    claim.sequence < correction.sequence,
    'claim receipt must be ordered before the refused correction',
  );
  assert.equal(claim.content, 'before', 'consumer sees the content that won the race');
});

test('timestamps and sequences use the injected clock deterministically', () => {
  const { queue, clock } = setup();
  queue.subscribe('s');
  const receipt = queue.publish('a');
  assert.equal(receipt.at, '2023-11-14T22:13:20.000Z');

  clock.advance(250);
  const correction = queue.correct({
    publishReceipt: receipt,
    expectedVersion: 1,
    requestId: 'r1',
    content: 'b',
  });
  assert.equal(correction.at, '2023-11-14T22:13:20.250Z');

  clock.advance(250);
  const claim = queue.claim('s');
  assert.equal(claim.at, '2023-11-14T22:13:20.500Z');
  assert.ok(claim.sequence > correction.sequence);
});

test('replaying a lost correction receipt returns the original result even after consumption', () => {
  const { queue } = setup();
  queue.subscribe('consumer');
  const published = queue.publish('v1');

  const original = queue.correct({
    publishReceipt: published,
    expectedVersion: 1,
    requestId: 'lost-receipt',
    content: 'v2',
  });
  assert.equal(original.ok, true);
  assert.equal(original.version, 2);

  const claim = queue.claim('consumer');
  const acked = queue.ack(claim);
  assert.equal(acked.ok, true);
  assert.equal(claim.content, 'v2');

  const replay = queue.correct({
    publishReceipt: published.receiptId, // receipt id string works too
    expectedVersion: 1,
    requestId: 'lost-receipt',
    content: 'v2',
  });

  assert.deepEqual(replay, original, 'replay returns a byte-for-byte original outcome');
  assert.equal(replay.sequence, original.sequence, 'replay must not consume a new sequence');
  assert.equal(queue.getCorrection('lost-receipt').sequence, original.sequence);

  assert.deepEqual(queue.getCorrection('lost-receipt'), original);
});

test('replaying a refused correction returns the same refusal, not a double-apply', () => {
  const { queue } = setup();
  queue.subscribe('consumer');
  const published = queue.publish('v1');

  const claim = queue.claim('consumer');
  const refusal = queue.correct({
    publishReceipt: published,
    expectedVersion: 1,
    requestId: 'refused',
    content: 'v2',
  });
  assert.equal(refusal.code, ERROR_CODES.CONTENT_FROZEN);

  const replay = queue.correct({
    publishReceipt: published,
    expectedVersion: 1,
    requestId: 'refused',
    content: 'v2',
  });
  assert.deepEqual(replay, refusal);
  assert.equal(queue.inspectMessage(published.messageId).version, 1);
});

test('a version mismatch is reported and stored without changing content', () => {
  const { queue } = setup();
  queue.subscribe('s');
  const published = queue.publish('v1');

  const mismatch = queue.correct({
    publishReceipt: published,
    expectedVersion: 2,
    requestId: 'wrong-version',
    content: 'unexpected',
  });

  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, ERROR_CODES.VERSION_MISMATCH);
  assert.equal(mismatch.currentVersion, 1);
  assert.equal(queue.claim('s').content, 'v1');
  assert.deepEqual(queue.getCorrection('wrong-version'), mismatch);
});

test('the same request id with different parameters is rejected', () => {
  const { queue } = setup();
  queue.subscribe('s');
  const first = queue.publish('one');
  const second = queue.publish('two');

  const ok = queue.correct({
    publishReceipt: first,
    expectedVersion: 1,
    requestId: 'shared-key',
    content: 'amended',
  });
  assert.equal(ok.ok, true);

  const conflict = queue.correct({
    publishReceipt: second,
    expectedVersion: 1,
    requestId: 'shared-key',
    content: 'amended',
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, ERROR_CODES.IDEMPOTENCY_KEY_REUSED);

  const unchanged = queue.correct({
    publishReceipt: first,
    expectedVersion: 1,
    requestId: 'shared-key',
    content: 'amended',
  });
  assert.deepEqual(unchanged, ok, 'the original key still resolves to the original outcome');
});

test('an unknown publish receipt is refused and its outcome is replayable', () => {
  const { queue } = setup();
  const missing = queue.correct({
    publishReceipt: 'publish-does-not-exist',
    expectedVersion: 1,
    requestId: 'ghost',
    content: 'anything',
  });

  assert.equal(missing.ok, false);
  assert.equal(missing.code, ERROR_CODES.PUBLISH_RECEIPT_UNKNOWN);
  const replay = queue.correct({
    publishReceipt: 'publish-does-not-exist',
    expectedVersion: 1,
    requestId: 'ghost',
    content: 'anything',
  });
  assert.deepEqual(replay, missing);
});

test('receipt objects must match the message they name', () => {
  const { queue } = setup();
  const a = queue.publish('a');
  const b = queue.publish('b');

  const wrong = queue.correct({
    publishReceipt: { receiptId: a.receiptId, messageId: b.messageId },
    expectedVersion: 1,
    requestId: 'mismatch',
    content: 'c',
  });
  assert.equal(wrong.code, ERROR_CODES.PUBLISH_RECEIPT_MISMATCH);
});

test('nack redelivers at the original position and ack retires the delivery', () => {
  const { queue } = setup();
  queue.subscribe('s');
  const first = queue.publish('first');
  const second = queue.publish('second');

  const claim1 = queue.claim('s');
  assert.equal(claim1.messageId, first.messageId);
  const nacked = queue.nack(claim1);
  assert.equal(nacked.requeuedAtPosition, first.position);

  const retry = queue.claim('s');
  assert.equal(retry.messageId, first.messageId);
  assert.equal(retry.position, first.position);
  assert.equal(retry.redelivery, true);

  const staleAck = queue.ack(claim1);
  assert.equal(staleAck.code, ERROR_CODES.CLAIM_NOT_ACTIVE);

  assert.equal(queue.ack(retry).ok, true);
  const next = queue.claim('s');
  assert.equal(next.messageId, second.messageId);

  assert.equal(queue.ack('claim-does-not-exist').code, ERROR_CODES.CLAIM_NOT_FOUND);
});

test('autoAck claims are frozen on delivery and need no ack', () => {
  const { queue } = setup();
  queue.subscribe('s');
  const published = queue.publish('v1');

  const first = queue.claim({ subscriptionId: 's', autoAck: true });
  assert.equal(first.acked, true);
  assert.equal(first.firstClaim, true);

  assert.equal(queue.claim('s'), null);
  assert.equal(
    queue.correct({
      publishReceipt: published,
      expectedVersion: 1,
      requestId: 'after-auto-ack',
      content: 'v2',
    }).code,
    ERROR_CODES.CONTENT_FROZEN,
  );
});

test('content is cloned on the way in and out', () => {
  const { queue } = setup();
  queue.subscribe('s');
  const payload = { nested: { list: [1, 2, 3] } };
  const published = queue.publish(payload);
  payload.nested.list.push(4);
  assert.deepEqual(queue.claim('s').content, { nested: { list: [1, 2, 3] } });

  const claim = queue.claim('s');
  claim.content.nested.list.push(99);
  const redelivery = queue.claim('s');
  assert.deepEqual(redelivery.content, { nested: { list: [1, 2, 3] } });

  const second = queue.publish({ a: 0 });
  const submitted = { a: 1 };
  const correction = queue.correct({
    publishReceipt: second,
    expectedVersion: 1,
    requestId: 'x',
    content: submitted,
  });
  assert.equal(correction.version, 2);
  submitted.a = 100;
  correction.version = 999;
  assert.equal(queue.getCorrection('x').version, 2);
  assert.deepEqual(queue.inspectMessage(second.messageId).content, { a: 1 });
});

test('inspectMessage exposes delivery metadata without leaking internal state', () => {
  const { queue } = setup();
  queue.subscribe('s');
  const published = queue.publish('v1');
  queue.correct({
    publishReceipt: published,
    expectedVersion: 1,
    requestId: 'r',
    content: 'v2',
  });
  const view = queue.inspectMessage(published.messageId);

  assert.equal(view.position, published.position);
  assert.equal(view.version, 2);
  assert.equal(view.correctionCount, 1);
  assert.equal(view.frozen, false);
  view.version = 100;
  assert.equal(queue.inspectMessage(published.messageId).version, 2);
  assert.equal(queue.inspectMessage('nope'), null);
});

test('subscribe is idempotent and unsubscribe stops future delivery', () => {
  const { queue } = setup();
  assert.deepEqual(queue.subscribe('s'), {
    subscriptionId: 's',
    alreadySubscribed: false,
    subscribedAt: '2023-11-14T22:13:20.000Z',
  });
  const again = queue.subscribe('s');
  assert.equal(again.alreadySubscribed, true);
  assert.deepEqual(queue.subscriptions(), ['s']);

  const published = queue.publish('m');
  assert.deepEqual(published.subscriptions, [{ subscriptionId: 's', position: 1 }]);

  assert.deepEqual(queue.unsubscribe('s'), { subscriptionId: 's', removed: true });
  assert.throws(() => queue.claim('s'), (error) => {
    assert.ok(error instanceof QueueInputError);
    assert.equal(error.code, ERROR_CODES.UNKNOWN_SUBSCRIPTION);
    return true;
  });
});

test('invalid inputs throw typed QueueInputError instead of corrupting state', () => {
  const { queue } = setup();
  queue.subscribe('s');
  const receipt = queue.publish('ok');

  const badCalls = [
    () => queue.publish('x', null),
    () => queue.publish('x', { metadata: () => {} }),
    () => queue.correct(null),
    () => queue.correct({ publishReceipt: receipt, expectedVersion: 0, requestId: 'r', content: 'c' }),
    () => queue.correct({ publishReceipt: receipt, expectedVersion: 1.5, requestId: 'r', content: 'c' }),
    () => queue.correct({ publishReceipt: receipt, expectedVersion: 1, requestId: '', content: 'c' }),
    () => queue.correct({ publishReceipt: '', expectedVersion: 1, requestId: 'r', content: 'c' }),
    () => queue.correct({ publishReceipt: receipt, expectedVersion: 1, requestId: 'r' }),
    () => queue.subscribe(''),
    () => queue.ack({}),
    () => queue.getCorrection(''),
  ];

  for (const call of badCalls) {
    assert.throws(call, (error) => {
      assert.ok(error instanceof QueueInputError, String(error));
      assert.equal(error.code, ERROR_CODES.INVALID_INPUT);
      return true;
    });
  }

  assert.throws(() => queue.claim('missing'), (error) => {
    assert.equal(error.code, ERROR_CODES.UNKNOWN_SUBSCRIPTION);
    return true;
  });

  // State remains usable and the rejected corrections changed nothing.
  const claim = queue.claim('s');
  assert.equal(claim.messageId, receipt.messageId);
  assert.equal(claim.version, 1);
});

test('manual clock rejects non-finite input and queue rejects a broken clock', () => {
  const clock = createManualClock(0);
  assert.throws(() => clock.advance(Number.NaN), QueueInputError);
  assert.throws(() => clock.set('later'), QueueInputError);

  const brokenQueue = createQueue({ now: () => 'not-a-date' });
  assert.throws(() => brokenQueue.publish('x'), QueueInputError);
});

test('a generated id collision is surfaced as an input error', () => {
  let counter = 0;
  const { queue } = setup({ ids: () => `fixed-${counter}` });
  queue.subscribe('s');
  queue.publish('a');
  counter = 0; // idFactory now returns the same id again
  assert.throws(
    () => queue.publish('b'),
    (error) => error.code === ERROR_CODES.INVALID_INPUT,
  );
});

test('position is the original delivery rank even when other messages exist', () => {
  const { queue } = setup();
  queue.subscribe('s');
  queue.publish('m1');
  const target = queue.publish('m2');
  queue.publish('m3');

  const corrected = queue.correct({
    publishReceipt: target,
    expectedVersion: 1,
    requestId: 'keep-rank',
    content: 'm2-corrected',
  });
  assert.equal(corrected.position, 2);
  assert.equal(corrected.version, 2);

  // Correcting does not reorder fan-out: m1, m2, m3 in publish order.
  const bodies = [];
  for (let i = 0; i < 3; i += 1) {
    const claim = queue.claim('s');
    bodies.push([claim.position, claim.content]);
    queue.ack(claim);
  }
  assert.deepEqual(bodies, [
    [1, 'm1'],
    [2, 'm2-corrected'],
    [3, 'm3'],
  ]);
});

test('compareReceipts orders distinct receipts and handles identical ones', () => {
  const { queue } = setup();
  queue.subscribe('s');
  const published = queue.publish('x');
  assert.equal(compareReceipts(published, published), 0);

  const claim = queue.claim('s');
  assert.ok(compareReceipts(published, claim) < 0);
  assert.ok(compareReceipts(claim, published) > 0);

  assert.throws(() => compareReceipts({}, claim), QueueInputError);
});

test('a frozen message accepts no correction from a second subscription either', () => {
  const { queue } = setup();
  queue.subscribe('a');
  queue.subscribe('b');
  const published = queue.publish('original');
  queue.claim('a');

  const fromB = queue.correct({
    publishReceipt: published,
    expectedVersion: 1,
    requestId: 'b-fix',
    content: 'from-b',
  });
  assert.equal(fromB.code, ERROR_CODES.CONTENT_FROZEN);
  assert.equal(fromB.frozenBySubscriptionId, 'a');
  assert.equal(queue.claim('b').content, 'original');
});

test('each request id keeps its own memoized outcome', () => {
  const { queue } = setup();
  queue.subscribe('s');
  const published = queue.publish('v1');

  const first = queue.correct({
    publishReceipt: published,
    expectedVersion: 1,
    requestId: 'first-try',
    content: 'v2',
  });
  assert.equal(first.ok, true);

  const second = queue.correct({
    publishReceipt: published,
    expectedVersion: 2,
    requestId: 'second-try',
    content: 'v3',
  });
  assert.equal(second.version, 3);

  // Both lost receipts replay independently and identically.
  assert.deepEqual(
    queue.correct({
      publishReceipt: published,
      expectedVersion: 1,
      requestId: 'first-try',
      content: 'v2',
    }),
    first,
  );
  assert.deepEqual(
    queue.correct({
      publishReceipt: published,
      expectedVersion: 2,
      requestId: 'second-try',
      content: 'v3',
    }),
    second,
  );
  assert.equal(queue.claim('s').content, 'v3');
});

test('two subscribers claim independently but share one frozen body', () => {
  const { queue } = setup();
  queue.subscribe('a');
  queue.subscribe('b');
  const published = queue.publish('v1');
  queue.correct({
    publishReceipt: published,
    expectedVersion: 1,
    requestId: 'c1',
    content: 'v2',
  });

  const a1 = queue.claim('a');
  const b1 = queue.claim('b');
  assert.equal(a1.firstClaim, true);
  assert.equal(b1.firstClaim, false);
  assert.deepEqual(a1.content, b1.content);
  assert.equal(a1.version, 2);
  assert.equal(b1.version, 2);

  queue.ack(a1);
  queue.ack(b1);
  assert.equal(queue.claim('a'), null);
  assert.equal(queue.claim('b'), null);
});

test('correction content can be null, a number, an array, or a string', () => {
  const { queue } = setup();
  queue.subscribe('s');
  const published = queue.publish('v1');

  const cases = [
    [1, null],
    [2, 42],
    [3, [1, 2, 3]],
    [4, 'text'],
  ];
  for (const [version, value] of cases) {
    const result = queue.correct({
      publishReceipt: published,
      expectedVersion: version,
      requestId: `prim-${version}`,
      content: value,
    });
    assert.equal(result.ok, true);
    assert.equal(result.version, version + 1);
  }
  assert.deepEqual(queue.claim('s').content, 'text');
});

test('corrections still work after a subscription is removed', () => {
  const { queue } = setup();
  queue.subscribe('s');
  const published = queue.publish('m');
  queue.unsubscribe('s');
  assert.throws(() => queue.claim('s'), (error) => {
    assert.equal(error.code, ERROR_CODES.UNKNOWN_SUBSCRIPTION);
    return true;
  });

  const corrected = queue.correct({
    publishReceipt: published,
    expectedVersion: 1,
    requestId: 'after-unsub',
    content: 'm2',
  });
  assert.equal(corrected.ok, true);
});

test('correct() accepts documented alternate key spellings', () => {
  const { queue } = setup();
  queue.subscribe('s');
  const published = queue.publish('v1');

  const viaAlternates = queue.correct({
    receipt: published,          // alias for publishReceipt
    expectedContentVersion: 1,   // alias for expectedVersion
    correctionId: 'alt-1',       // alias for requestId
    newContent: 'v2',            // alias for content
  });
  assert.equal(viaAlternates.ok, true);
  assert.equal(viaAlternates.version, 2);
  assert.deepEqual(queue.getCorrection('alt-1'), viaAlternates);

  const viaString = queue.correct({
    publishReceipt: published.receiptId,
    expectedVersion: 2,
    requestId: 'alt-2',
    content: 'v3',
  });
  assert.equal(viaString.ok, true);
  assert.equal(viaString.version, 3);
});

test('claim accepts a bare subscription id or an options object', () => {
  const { queue } = setup();
  queue.subscribe('a');
  queue.subscribe('b');
  const published = queue.publish('m');

  const viaObject = queue.claim({ subscriptionId: 'a', autoAck: true });
  assert.equal(viaObject.acked, true);
  assert.equal(viaObject.content, 'm');

  const viaId = queue.claim('b');
  assert.equal(viaId.subscriptionId, 'b');
  assert.equal(viaId.acked, false);

  assert.equal(queue.ack(viaId.claimId).ok, true);
  assert.equal(queue.correct({ publishReceipt: published, expectedVersion: 1, requestId: 'x', content: 'y' }).code, ERROR_CODES.CONTENT_FROZEN);
});
