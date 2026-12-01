'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PayloadStore, createBroker, ErrorCodes, ClaimStatus } = require('../src');

function setup(t, { ttl = 1_000, chunkSize = 16 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-edge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new PayloadStore({ dir, chunkSize });
  const clock = {
    value: 5_000,
    now() {
      return this.value;
    },
    advance(ms) {
      this.value += ms;
    },
  };
  const broker = createBroker({ store, now: () => clock.value, ttl });
  return { store, broker, clock, dir };
}

function body(tag, size = 200) {
  return Buffer.from(`${tag}-` + 'x'.repeat(size)).toString();
}

test('several readers can stream the same body concurrently', async (t) => {
  const { broker } = setup(t, { chunkSize: 11 });
  const payload = body('shared', 400);
  broker.publish('m1', payload, { subscribers: ['a', 'b', 'c'] });

  const readers = await Promise.all(
    ['a', 'b', 'c'].map((who) => broker.openBody('m1', who)),
  );
  assert.equal(broker.state('m1').readers, 3);

  const bodies = await Promise.all(readers.map((reader) => reader.readAll()));
  for (const result of bodies) assert.equal(result.toString(), payload);
  assert.equal(broker.state('m1').readers, 0);
});

test('a live claim keeps the body while the other subscription is done', async (t) => {
  const { broker, clock, store } = setup(t, { ttl: 500 });
  broker.publish('m1', 'body', { subscribers: ['a', 'b'] });

  // Alice confirms; Bob still holds a live claim.
  broker.ack('m1', 'a');
  const bob = broker.dispatch('m1', 'b').claim;
  assert.equal(bob.status, ClaimStatus.LIVE);
  clock.advance(10);
  broker.maintenance();
  assert.equal(broker.live('m1'), true, 'Bob has a live claim and may still read');

  // Bob reads, which consumes the claim, but Bob has not acked, so the body
  // still survives for a retry.
  assert.equal((await broker.readBody('m1', 'b', { claim: bob.token })).toString(), 'body');
  assert.equal(broker.live('m1'), true, 'Bob has not confirmed yet');

  // Only Bob's confirmation lets the body go.
  broker.ack('m1', 'b');
  await broker.reclaimed('m1');
  assert.equal(store.has('m1'), false);
});

test('an expired unused claim alone does not reclaim a retryable subscription', async (t) => {
  const { broker, clock, store } = setup(t, { ttl: 50 });
  broker.publish('m1', 'body', { subscribers: ['a'] });
  broker.dispatch('m1', 'a');
  clock.advance(51);
  broker.maintenance();
  // 'a' never acked or timed out, so it can still retry: keep the body.
  assert.equal(store.has('m1'), true);
  assert.equal(broker.state('m1').claims.length, 0);
});

test('unsubscribing the last possible receiver reclaims the body', async (t) => {
  const { broker, store } = setup(t);
  broker.publish('m1', 'body', { subscribers: ['a', 'b'] });
  broker.unsubscribe('m1', 'a');
  assert.equal(broker.live('m1'), true, 'b still a possible receiver');
  broker.unsubscribe('m1', 'b');
  await broker.reclaimed('m1');
  assert.equal(store.has('m1'), false);
  assert.equal(broker.messageCount, 0);
});

test('unsubscribe revokes an outstanding claim', async (t) => {
  const { broker } = setup(t, { ttl: 100 });
  broker.publish('m1', 'body', { subscribers: ['a', 'b'] });
  const { claim } = broker.dispatch('m1', 'a');
  broker.unsubscribe('m1', 'a');
  assert.equal(broker.inspectClaim(claim.token).status, ClaimStatus.REVOKED);
  await assert.rejects(
    broker.openBody('m1', 'a', { claim: claim.token }),
    (error) => error.code === ErrorCodes.SUBSCRIPTION_CLOSED,
  );
});

test('the broker survives an open on a claimed message after body reclaim', async (t) => {
  const { broker, clock, store } = setup(t, { ttl: 10 });
  broker.publish('m1', 'body', { subscribers: ['a'] });
  const { claim } = broker.dispatch('m1', 'a');
  clock.advance(11);
  broker.ack('m1', 'a'); // ack revokes and closes the only subscription
  await broker.reclaimed('m1');
  assert.equal(store.has('m1'), false);

  // Late use of the expired claim is an explicit CLAIM_EXPIRED, not a crash.
  await assert.rejects(
    broker.openBody('m1', 'a', { claim: claim.token }),
    (error) =>
      error.code === ErrorCodes.CLAIM_EXPIRED || error.code === ErrorCodes.CLAIM_REVOKED,
  );
  assert.deepEqual(store.errors, []);
});

test('an acked subscription may start another round while the message is unsealed', async (t) => {
  const { broker } = setup(t);
  broker.publish('m1', 'body', { subscribers: ['a', 'b'] });
  await broker.readBody('m1', 'a');
  broker.ack('m1', 'a');
  // Bob has not confirmed, so the message is still unsealed and a may retry.
  assert.equal(broker.live('m1'), true);
  const { claim } = broker.dispatch('m1', 'a');
  assert.equal(claim.attempt, 2);
  assert.equal((await broker.readBody('m1', 'a', { claim: claim.token })).toString(), 'body');

  // Once every subscription has confirmed, the message seals and the body is
  // reclaimed; no further round can be started.
  broker.ack('m1', 'a');
  broker.ack('m1', 'b');
  await broker.reclaimed('m1');
  assert.throws(
    () => broker.issueClaim('m1', 'a'),
    (error) => error.code === ErrorCodes.UNKNOWN_MESSAGE,
  );
});

test('dispatch(es) for two subscribers are independent', async (t) => {
  const { broker } = setup(t, { ttl: 100 });
  broker.publish('m1', 'body', { subscribers: ['a', 'b'] });
  const a = broker.dispatch('m1', 'a').claim;
  const b = broker.dispatch('m1', 'b').claim;
  assert.notEqual(a.token, b.token);
  assert.equal(a.attempt, 1);
  assert.equal(b.attempt, 1);

  await broker.readBody('m1', 'a', { claim: a.token });
  // Using a's claim must not consume b's.
  assert.equal(broker.inspectClaim(b.token).status, ClaimStatus.LIVE);
  await broker.readBody('m1', 'b', { claim: b.token });
});

test('presenting a token for an already-reclaimed message reports the token state', async (t) => {
  const { broker, clock } = setup(t, { ttl: 10 });
  broker.publish('m1', 'body', { subscribers: ['a'] });
  const { claim } = broker.dispatch('m1', 'a');
  clock.advance(11);
  broker.ack('m1', 'a');
  await broker.reclaimed('m1');

  // The message is gone, but the token is still explainable.
  assert.equal(broker.inspectClaim(claim.token).status, ClaimStatus.REVOKED);
  await assert.rejects(
    broker.openBody('m1', 'a', { claim: claim.token }),
    (error) => error.code === ErrorCodes.CLAIM_REVOKED,
  );
  // Without a token the message itself is simply unknown.
  await assert.rejects(
    broker.openBody('m1', 'a'),
    (error) => error.code === ErrorCodes.UNKNOWN_MESSAGE,
  );
});

test('unknown ids and duplicate ids are rejected with stable codes', async (t) => {
  const { broker } = setup(t);
  assert.throws(() => broker.header('nope'), (error) => error.code === ErrorCodes.UNKNOWN_MESSAGE);
  assert.throws(
    () => broker.issueClaim('nope', 'a'),
    (error) => error.code === ErrorCodes.UNKNOWN_MESSAGE,
  );

  broker.publish('m1', 'body', { subscribers: ['a'] });
  assert.throws(
    () => broker.publish('m1', 'body'),
    (error) => error.code === ErrorCodes.DUPLICATE_MESSAGE,
  );
  assert.throws(
    () => broker.subscribe('m1', 'a'),
    (error) => error.code === ErrorCodes.DUPLICATE_SUBSCRIBER,
  );
  assert.throws(
    () => broker.issueClaim('m1', 'ghost'),
    (error) => error.code === ErrorCodes.UNKNOWN_SUBSCRIBER,
  );
  assert.equal(broker.inspectClaim('made-up-token').status, ClaimStatus.UNKNOWN);
});

test('ack and timeout callbacks fire exactly once per round', async (t) => {
  const acks = [];
  const timeouts = [];
  const { broker } = setup(t);
  broker.publish('m1', 'body', {
    subscribers: [
      { id: 'a', ack: (payload) => acks.push(payload) },
      { id: 'b', timeout: (payload) => timeouts.push(payload) },
    ],
  });
  broker.ack('m1', 'a');
  broker.timeout('m1', 'b');
  assert.equal(acks.length, 1);
  assert.equal(timeouts.length, 1);
  assert.equal(acks[0].messageId, 'm1');
  assert.equal(timeouts[0].result, 'timeout');

  // Timeout leaves b retryable, so the body is still here; ack it to finish.
  assert.equal(broker.live('m1'), true);
  broker.ack('m1', 'b');
  await broker.reclaimed('m1');
  assert.equal(broker.live('m1'), false);
});

test('chunk size can be chosen per read', async (t) => {
  const { broker } = setup(t, { chunkSize: 1024 });
  broker.publish('m1', 'y'.repeat(100), { subscribers: ['a'] });
  const reader = await broker.openBody('m1', 'a', { chunkSize: 7 });
  const lengths = [];
  for await (const chunk of reader) lengths.push(chunk.length);
  assert.ok(lengths.every((n) => n <= 7));
  assert.equal(lengths.reduce((a, b) => a + b, 0), 100);
});

test('an invalid subscriber list stores nothing', async (t) => {
  const { broker, store } = setup(t);
  assert.throws(
    () => broker.publish('m1', 'body', { subscribers: ['a', 'a'] }),
    (error) => error.code === ErrorCodes.DUPLICATE_SUBSCRIBER,
  );
  assert.equal(store.has('m1'), false);
  assert.deepEqual(await store.listFiles(), []);
  // The id is free again, so a corrected publish succeeds.
  broker.publish('m1', 'body', { subscribers: ['a', 'a2'] });
  assert.equal((await broker.readBody('m1', 'a')).toString(), 'body');
});

test('two concurrent opens for one subscription do not double-use a claim', async (t) => {
  const { broker } = setup(t, { chunkSize: 5 });
  const payload = body('concurrent', 60);
  broker.publish('m1', payload, { subscribers: ['a'] });
  broker.issueClaim('m1', 'a');

  const [first, second] = await Promise.allSettled([
    broker.openBody('m1', 'a'),
    broker.openBody('m1', 'a'),
  ]);
  // Each call either opens its own reader (second reuses/creates a claim) or
  // fails cleanly; a claim must never be consumed twice.
  const statuses = [first.status, second.status];
  assert.ok(statuses.includes('fulfilled'));
  for (const result of [first, second]) {
    if (result.status === 'fulfilled') {
      assert.equal((await result.value.readAll()).toString(), payload);
    } else {
      assert.ok(
        [ErrorCodes.CLAIM_USED, ErrorCodes.UNKNOWN_CLAIM, ErrorCodes.NO_CLAIM].includes(
          result.reason.code,
        ),
      );
    }
  }
});

test('a message published with no subscribers can gain them later', async (t) => {
  const { broker, store } = setup(t);
  broker.publish('m1', 'body');
  broker.maintenance();
  assert.equal(broker.live('m1'), true, 'unsealed with no subscribers keeps the body');
  assert.equal(store.has('m1'), true);

  broker.subscribe('m1', 'a');
  assert.equal((await broker.readBody('m1', 'a')).toString(), 'body');
  broker.ack('m1', 'a');
  await broker.reclaimed('m1');
  assert.equal(broker.live('m1'), false);
});

test('repeating ack or timeout for the same round is a no-op', async (t) => {
  const { broker } = setup(t);
  broker.publish('m1', 'body', { subscribers: ['a', 'b'] });

  const first = broker.ack('m1', 'a');
  const again = broker.ack('m1', 'a');
  assert.equal(first.changed, true);
  assert.equal(again.changed, false);
  assert.equal(again.outcome.result, 'ack');

  const when = broker.timeout('m1', 'b');
  const whenAgain = broker.timeout('m1', 'b');
  assert.equal(when.changed, true);
  assert.equal(whenAgain.changed, false);
  assert.equal(whenAgain.outcome.result, 'timeout');

  // Both are terminal-ish for this round; ack the timed-out one to reclaim.
  broker.ack('m1', 'b');
  await broker.reclaimed('m1');
  assert.equal(broker.live('m1'), false);
});

test('the store remains consistent after many messages', async (t) => {
  const { broker, store } = setup(t, { ttl: 50, chunkSize: 32 });
  for (let i = 0; i < 20; i += 1) {
    broker.publish(`m${i}`, body(`msg-${i}`, 80), { subscribers: ['a', 'b'] });
  }
  assert.equal(broker.messageCount, 20);
  assert.equal((await store.listFiles()).length, 20);

  for (let i = 0; i < 20; i += 1) {
    assert.equal((await broker.readBody(`m${i}`, 'a')).toString(), body(`msg-${i}`, 80));
  }
  for (let i = 0; i < 20; i += 1) {
    broker.ack(`m${i}`, 'a');
    broker.unsubscribe(`m${i}`, 'b');
  }
  await Promise.all(Array.from({ length: 20 }, (_, i) => broker.reclaimed(`m${i}`)));
  assert.equal(broker.messageCount, 0);
  assert.equal((await store.listFiles()).length, 0);
  assert.deepEqual(store.errors, []);
});
