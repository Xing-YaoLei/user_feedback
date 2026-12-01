'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { PayloadStore, createBroker, ErrorCodes, ClaimStatus } = require('../src');

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'payload-delivery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, payloads: path.join(dir, 'payloads') };
}

function manualClock(start = 1_000) {
  let value = start;
  return {
    now: () => value,
    set(next) {
      value = next;
    },
    advance(ms) {
      value += ms;
    },
  };
}

async function setup(t, { ttl = 100, chunkSize = 16, body } = {}) {
  const { dir, payloads } = workspace(t);
  const store = new PayloadStore({ dir: payloads });
  await store.init();
  const clock = manualClock();
  const broker = createBroker({ store, now: clock.now, ttl, chunkSize });
  const payload = body || 'the quick brown fox jumps over the lazy dog '.repeat(10);
  return { store, broker, clock, payload, dir, payloads };
}

async function drain(reader) {
  const parts = [];
  for await (const chunk of reader) parts.push(chunk);
  return Buffer.concat(parts);
}

test('header arrives before the body and the body is stored once', async (t) => {
  const { store, broker, payload, payloads } = await setup(t);
  const header = broker.publish('m1', payload, { subscribers: ['alice', 'bob'] });

  assert.equal(header.messageId, 'm1');
  assert.equal(header.size, Buffer.byteLength(payload));
  assert.equal(header.subscriberCount, 2);
  assert.equal(header.openReaders, 0);

  // Exactly one payload file on disk, regardless of subscriber count.
  assert.equal((await store.listFiles()).length, 1);
  assert.equal((await fsp.readdir(payloads)).filter((f) => f.endsWith('.payload')).length, 1);

  const delivered = broker.dispatch('m1', 'alice');
  assert.equal(delivered.header.messageId, 'm1');
  assert.equal(delivered.claim.subscriberId, 'alice');
  assert.equal(delivered.claim.status, ClaimStatus.LIVE);
});

test('a claim opens a chunked reader and the chunks reassemble exactly', async (t) => {
  const { broker, payload } = await setup(t, { chunkSize: 13 });
  broker.publish('m1', payload, { subscribers: ['alice'] });
  const { claim } = broker.dispatch('m1', 'alice');

  const reader = await broker.openBody('m1', 'alice', { claim: claim.token });
  const chunks = [];
  for await (const chunk of reader) {
    assert.ok(chunk.length <= 13);
    chunks.push(chunk);
  }
  assert.ok(chunks.length > 1, 'body must be delivered in multiple chunks');
  assert.equal(Buffer.concat(chunks).toString(), payload);
  assert.equal(reader.bytesRead, Buffer.byteLength(payload));
  assert.equal(reader.closed, true);
});

test('a claim is single use', async (t) => {
  const { broker } = await setup(t);
  broker.publish('m1', 'body', { subscribers: ['alice'] });
  const { claim } = broker.dispatch('m1', 'alice');
  await broker.readBody('m1', 'alice', { claim: claim.token });

  await assert.rejects(
    broker.openBody('m1', 'alice', { claim: claim.token }),
    (error) => error.code === ErrorCodes.CLAIM_USED,
  );
  assert.equal(broker.inspectClaim(claim.token).status, ClaimStatus.USED);
});

test('a claim is bound to its subscription', async (t) => {
  const { broker } = await setup(t);
  broker.publish('m1', 'body', { subscribers: ['alice', 'bob'] });
  const { claim } = broker.dispatch('m1', 'alice');

  await assert.rejects(
    broker.openBody('m1', 'bob', { claim: claim.token }),
    (error) => error.code === ErrorCodes.CLAIM_NOT_OWNED,
  );
  // Alice can still use it.
  const reader = await broker.openBody('m1', 'alice', { claim: claim.token });
  assert.equal((await drain(reader)).toString(), 'body');
});

test('an expired claim cannot open a new reader', async (t) => {
  const { broker, clock } = await setup(t, { ttl: 100 });
  broker.publish('m1', 'body', { subscribers: ['alice'] });
  const { claim } = broker.dispatch('m1', 'alice');
  clock.advance(99);
  assert.equal(broker.inspectClaim(claim.token).status, ClaimStatus.LIVE);
  clock.advance(1); // exactly at expiry
  assert.equal(broker.inspectClaim(claim.token).status, ClaimStatus.EXPIRED);
  await assert.rejects(
    broker.openBody('m1', 'alice', { claim: claim.token }),
    (error) => error.code === ErrorCodes.CLAIM_EXPIRED,
  );
});

test('after expiry a fresh claim reads the full body from the start', async (t) => {
  const { broker, clock, payload } = await setup(t, { ttl: 100 });
  broker.publish('m1', payload, { subscribers: ['alice'] });
  const first = broker.dispatch('m1', 'alice').claim;
  clock.advance(150);

  const second = broker.dispatch('m1', 'alice').claim;
  assert.notEqual(second.token, first.token);
  assert.equal(second.attempt, 2);
  const body = await broker.readBody('m1', 'alice', { claim: second.token });
  assert.equal(body.toString(), payload);
});

test('a reader that opened continues after its claim expires', async (t) => {
  const { broker, clock, payload } = await setup(t, { ttl: 100, chunkSize: 5 });
  broker.publish('m1', payload, { subscribers: ['alice'] });
  const { claim } = broker.dispatch('m1', 'alice');

  const reader = await broker.openBody('m1', 'alice', { claim: claim.token });
  const iterator = reader[Symbol.asyncIterator]();
  const first = await iterator.next();
  assert.ok(first.value.length > 0);

  clock.advance(10_000); // claim long expired
  assert.equal(broker.inspectClaim(claim.token).status, ClaimStatus.USED);
  const rest = [];
  for (;;) {
    const step = await iterator.next();
    if (step.done) break;
    rest.push(step.value);
  }
  assert.equal(Buffer.concat([first.value, ...rest]).toString(), payload);
});

test('a reader can be closed deliberately before the end', async (t) => {
  const { broker, payload } = await setup(t, { chunkSize: 8 });
  broker.publish('m1', payload, { subscribers: ['alice'] });
  const reader = await broker.openBody('m1', 'alice');
  const iterator = reader[Symbol.asyncIterator]();
  await iterator.next();
  reader.close();
  assert.equal(reader.closed, true);
  assert.equal(broker.state('m1').readers, 0);
});

test('reclamation waits for every subscription that can still claim', async (t) => {
  const { broker, clock, store } = await setup(t, { ttl: 100 });
  broker.publish('m1', 'body', { subscribers: ['alice', 'bob'] });
  clock.advance(200); // both first-round claims (if any) would be long gone

  // Alice confirms, Bob has not.
  broker.ack('m1', 'alice');
  assert.equal(broker.live('m1'), true, 'bob may still claim, so the body stays');

  // Bob's claim arrives and is live.
  broker.dispatch('m1', 'bob');
  assert.equal(broker.live('m1'), true);

  // Wait past Bob's claim: the body stays because Bob may retry.
  clock.advance(200);
  broker.maintenance();
  assert.equal(broker.live('m1'), true);

  // Only after Bob acked or timed out (which still lets him retry) — wait, a
  // timeout keeps the body; an ack releases it.
  const before = broker.state('m1');
  assert.equal(before.possibleReceivers, 1);
  broker.ack('m1', 'bob');
  assert.equal(broker.state('m1').possibleReceivers, 0);
  await broker.reclaimed('m1');
  assert.equal(store.has('m1'), false);
});

test('reclamation waits for an open reader even after all subscriptions acked', async (t) => {
  const { broker, payload, store } = await setup(t, { ttl: 100, chunkSize: 4 });
  broker.publish('m1', payload, { subscribers: ['alice', 'bob'] });
  const reader = await broker.openBody('m1', 'alice');
  const iterator = reader[Symbol.asyncIterator]();
  await iterator.next();

  broker.ack('m1', 'alice');
  broker.ack('m1', 'bob');
  broker.maintenance();
  assert.equal(broker.live('m1'), true, 'open reader must keep the body');
  assert.equal(store.has('m1'), true);

  for (;;) {
    const step = await iterator.next();
    if (step.done) break;
  }
  await broker.reclaimed('m1');
  assert.equal(store.has('m1'), false);
});

test('ack and timeout do not interrupt an already-open reader', async (t) => {
  const { broker, clock, payload } = await setup(t, { ttl: 100, chunkSize: 6 });
  broker.publish('m1', payload, { subscribers: ['alice', 'bob'] });

  const reader = await broker.openBody('m1', 'alice');
  const iterator = reader[Symbol.asyncIterator]();
  await iterator.next();

  broker.ack('m1', 'alice');
  broker.timeout('m1', 'bob');
  clock.advance(10_000);

  const parts = [];
  for (;;) {
    const step = await iterator.next();
    if (step.done) break;
    parts.push(step.value);
  }
  assert.equal(parts.length > 0, true);
  assert.equal(reader.closed, true);
  assert.equal(broker.live('m1'), true, 'bob timed out but may retry');
});

test('when every subscription confirms, the body is reclaimed', async (t) => {
  const { broker, payload } = await setup(t, { ttl: 100 });
  broker.publish('m1', payload, { subscribers: ['alice', 'bob'] });

  const firstRead = await broker.readBody('m1', 'alice');
  assert.equal(firstRead.toString(), payload);
  broker.ack('m1', 'alice');
  assert.equal(broker.live('m1'), true, 'bob may still claim');

  broker.ack('m1', 'bob');
  await broker.reclaimed('m1');
  assert.equal(broker.live('m1'), false);
});

test('a fresh claim after a timeout reads the complete body from the start', async (t) => {
  const { broker, clock, payload, store } = await setup(t, { ttl: 50, chunkSize: 9 });
  broker.publish('m1', payload, { subscribers: ['alice'] });

  const first = broker.dispatch('m1', 'alice').claim;
  clock.advance(51);
  broker.timeout('m1', 'alice');
  // Timed out, so the body must stay available for a retry.
  assert.equal(store.has('m1'), true);
  assert.equal(broker.live('m1'), true);

  const retry = broker.dispatch('m1', 'alice').claim;
  assert.equal(retry.status, ClaimStatus.LIVE);
  assert.notEqual(retry.token, first.token);
  const body = await broker.readBody('m1', 'alice', { claim: retry.token });
  assert.equal(body.toString(), payload);
});

test('a claim issued before ack is revoked by the ack', async (t) => {
  const { broker } = await setup(t, { ttl: 100 });
  broker.publish('m1', 'body', { subscribers: ['alice'] });
  const { claim } = broker.dispatch('m1', 'alice');
  broker.ack('m1', 'alice');
  assert.equal(broker.inspectClaim(claim.token).status, ClaimStatus.REVOKED);
  await assert.rejects(
    broker.openBody('m1', 'alice', { claim: claim.token }),
    (error) => error.code === ErrorCodes.CLAIM_REVOKED,
  );
});

test('sealed messages reject new subscribers and claims but honour open readers', async (t) => {
  const { broker } = await setup(t, { ttl: 100 });
  broker.publish('m1', 'body', { subscribers: ['alice'] });
  const reader = await broker.openBody('m1', 'alice');
  broker.seal('m1');
  assert.equal(broker.live('m1'), true);
  assert.throws(
    () => broker.subscribe('m1', 'carol'),
    (error) => error.code === ErrorCodes.MESSAGE_SEALED,
  );
  assert.throws(
    () => broker.issueClaim('m1', 'alice'),
    (error) => error.code === ErrorCodes.MESSAGE_SEALED,
  );
  assert.equal((await drain(reader)).toString(), 'body');
  await broker.reclaimed('m1');
  assert.equal(broker.live('m1'), false);
});

test('one subscription acks, the other times out: open read continues and a new round gets the full body', async (t) => {
  const { broker, clock, payload } = await setup(t, { ttl: 60, chunkSize: 7 });
  broker.publish('m1', payload, { subscribers: ['alice', 'bob'] });

  // Alice opens a read and consumes only the first chunk.
  const first = broker.dispatch('m1', 'alice').claim;
  const reader = await broker.openBody('m1', 'alice', { claim: first.token });
  const iterator = reader[Symbol.asyncIterator]();
  const head = await iterator.next();
  assert.ok(head.value.length > 0);

  // Alice confirms, Bob times out, both rounds expire.
  broker.ack('m1', 'alice');
  clock.advance(60);
  broker.timeout('m1', 'bob');
  clock.advance(1_000);
  broker.maintenance();

  // The already-open read is still alive and can be read to the end.
  const rest = [];
  for (;;) {
    const step = await iterator.next();
    if (step.done) break;
    rest.push(step.value);
  }
  const whole = Buffer.concat([head.value, ...rest]);
  assert.equal(whole.toString(), payload);

  // The body was kept: Bob timed out, which is not confirmation.
  assert.equal(broker.live('m1'), true);

  // A brand new round of credentials can start over from byte zero.
  const retry = broker.dispatch('m1', 'bob').claim;
  assert.equal(retry.status, ClaimStatus.LIVE);
  const again = await broker.readBody('m1', 'bob', { claim: retry.token });
  assert.equal(again.toString(), payload);

  // Alice may also open a new round, since the message is still unsealed.
  const aliceAgain = broker.dispatch('m1', 'alice').claim;
  const third = await broker.readBody('m1', 'alice', { claim: aliceAgain.token });
  assert.equal(third.toString(), payload);
});

test('offers header-first dispatch and explicit claim issuance identically', async (t) => {
  const { broker, payload } = await setup(t);
  broker.publish('m1', payload, { subscribers: ['alice'] });

  const viaDispatch = broker.dispatch('m1', 'alice');
  assert.equal(viaDispatch.header.messageId, 'm1');
  assert.equal(viaDispatch.claim.status, ClaimStatus.LIVE);
  assert.equal(viaDispatch.claim.messageId, 'm1');

  const viaIssue = broker.issueClaim('m1', 'alice');
  // A fresh claim supersedes the older one as the subscription's current
  // credential, but the older one is only invalidated once used or expired.
  assert.equal(viaIssue.attempt, viaDispatch.claim.attempt + 1);

  const body = await broker.readBody('m1', 'alice', { claim: viaIssue.token });
  assert.equal(body.toString(), payload);
});

test('claim tokens are unguessable and distinct per issuance', async (t) => {
  const { broker } = await setup(t);
  broker.publish('m1', 'body', { subscribers: ['alice', 'bob'] });
  const tokens = new Set();
  for (let i = 0; i < 25; i += 1) {
    const who = i % 2 === 0 ? 'alice' : 'bob';
    tokens.add(broker.issueClaim('m1', who).token);
  }
  assert.equal(tokens.size, 25);
  for (const token of tokens) {
    assert.ok(token.length >= 20);
    assert.equal(broker.inspectClaim(token).status, ClaimStatus.LIVE);
  }
});

test('a reader opened before expiry is unaffected by expiry and can be closed early', async (t) => {
  const { broker, clock, payload } = await setup(t, { ttl: 10, chunkSize: 3 });
  broker.publish('m1', payload, { subscribers: ['alice'] });
  const reader = await broker.openBody('m1', 'alice');
  const iterator = reader[Symbol.asyncIterator]();
  await iterator.next();
  clock.advance(100_000);
  // Active read still works.
  const second = await iterator.next();
  assert.ok(second.value.length > 0);
  reader.close();
  assert.equal(reader.closed, true);
  assert.equal(broker.state('m1').readers, 0);
});
