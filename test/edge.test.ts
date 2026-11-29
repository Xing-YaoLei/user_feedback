import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCluster } from './harness.ts';
import { installDropRules } from './faults.ts';

test('losing open-view after everyone sealed: retransmit heals without duplicates', () => {
  const cluster = createCluster({
    views: [
      { view: 'v1', members: ['a', 'b'] },
      { view: 'v2', members: ['a', 'b'] },
    ],
  });
  cluster.publish('a', { n: 1 });
  cluster.publish('a', { n: 2 });
  cluster.drain();

  const { rules } = installDropRules(cluster.transport);
  // Drop the first open-view delivery to a, so a stays sealed while b opens.
  rules.push({ kind: 'open-view', to: 'a', round: 1, once: true });

  cluster.manager.requestSwitch();
  cluster.drain();

  // Manager considers the round opened; a is still sealed in v1.
  assert.equal(cluster.manager.roundPhase, 'opened');
  assert.equal(cluster.manager.view, 'v2');
  assert.equal(cluster.node('b').currentView, 'v2');
  assert.equal(cluster.node('a').currentView, 'v1');
  assert.equal(cluster.node('a').currentStatus, 'sealed');

  // Re-send the *same* round's authorisation; a must open without re-delivering.
  rules.length = 0;
  cluster.manager.retransmitOpen();
  cluster.drain();

  assert.equal(cluster.node('a').currentView, 'v2', 'a recovered into v2');
  assert.equal(cluster.node('a').currentStatus, 'normal');
  const aOld = cluster.delivered
    .get('a')!
    .filter((record) => record.view === 'v1')
    .map((record) => record.seq);
  assert.deepEqual(aOld, [1, 2], 'a delivered 1,2 exactly once');
});

test('a sealed survivor accepts a newer retry without duplicating deliveries', () => {
  const cluster = createCluster({
    views: [
      { view: 'v1', members: ['a', 'b'] },
      { view: 'v2', members: ['a', 'b'] },
    ],
  });
  cluster.publish('a', { n: 1 });
  cluster.publish('a', { n: 2 });
  cluster.drain();

  const { rules } = installDropRules(cluster.transport);
  // b's seal-ack never reaches the manager, so the round cannot open. Both
  // survivors seal, but the manager is still waiting.
  rules.push({ kind: 'seal-ack', from: 'b', round: 1 });

  const first = cluster.manager.requestSwitch();
  cluster.drain();
  assert.equal(cluster.node('a').currentStatus, 'sealed');
  assert.equal(cluster.node('b').currentStatus, 'sealed');
  assert.equal(cluster.node('a').currentView, 'v1');
  assert.equal(cluster.manager.roundPhase, 'waiting-acks');

  // Deterministic stall -> failure, then a new round number.
  cluster.manager.tick('ack lost');
  cluster.drain();
  assert.equal(cluster.node('a').currentStatus, 'halted');

  rules.length = 0;
  const retry = cluster.manager.retry();
  assert.equal(retry.round, first.round + 1);
  cluster.drain();

  assert.equal(cluster.manager.outcome!.ok, true, JSON.stringify(cluster.manager.outcome));
  for (const id of ['a', 'b']) {
    assert.equal(cluster.node(id).currentView, 'v2', `${id} opened v2`);
    const old = cluster.delivered
      .get(id)!
      .filter((record) => record.view === 'v1')
      .map((record) => record.seq);
    assert.deepEqual(old, [1, 2], `${id} delivered 1,2 exactly once`);
  }
});

test('new-view publishing starts at seq 1 and uses the new allocator independently', () => {
  const cluster = createCluster({
    views: [
      { view: 'v1', members: ['a', 'b'] },
      { view: 'v2', members: ['a', 'b'] },
    ],
  });
  cluster.publish('a', { n: 1 });
  cluster.publish('b', { n: 2 });
  cluster.drain();
  assert.equal(cluster.manager.highWaterOf('v1'), 2);

  cluster.manager.requestSwitch();
  cluster.drain();
  assert.equal(cluster.manager.view, 'v2');

  const seqA = cluster.publish('a', { n: 'x' });
  const seqB = cluster.publish('b', { n: 'y' });
  cluster.drain();
  assert.equal(seqA, 1, 'v2 allocator starts fresh at 1');
  assert.equal(seqB, 2, 'v2 allocator is shared and monotonic');

  for (const id of ['a', 'b']) {
    assert.deepEqual(
      cluster.delivered
        .get(id)!
        .filter((r) => r.view === 'v2')
        .map((r) => r.seq),
      [1, 2],
      `${id} v2 deliveries`,
    );
  }
});

test('a message bound to one payload cannot be replayed with another payload', () => {
  const cluster = createCluster({
    views: [{ view: 'v1', members: ['a', 'b'] }],
  });
  cluster.publish('a', { n: 1 });
  cluster.drain();
  assert.deepEqual(cluster.node('b').deliveredSeqs, [1]);

  // Replay seq 1 to b with a different payload: rejected, no delivery.
  cluster.transport.send('a', 'b', {
    kind: 'view-message',
    view: 'v1',
    seq: 1,
    sender: 'a',
    payload: { tag: 'op', body: { n: 'forged' } },
  });
  cluster.drain();

  assert.deepEqual(cluster.node('b').deliveredSeqs, [1], 'still only seq 1');
  assert.ok(
    cluster.node('b').events.some((e) => e.type === 'conflict'),
    'b flagged the conflicting binding',
  );
});

test('a non-member cannot inject view messages', () => {
  const cluster = createCluster({
    views: [{ view: 'v1', members: ['a', 'b'] }],
  });
  cluster.publish('a', { n: 1 });
  cluster.drain();

  cluster.transport.send('intruder', 'b', {
    kind: 'view-message',
    view: 'v1',
    seq: 2,
    sender: 'intruder',
    payload: { tag: 'op', body: { n: 2 } },
  });
  cluster.drain();
  assert.deepEqual(cluster.node('b').deliveredSeqs, [1]);
  assert.ok(
    cluster.node('b').events.some(
      (e) => e.type === 'rejected' && e.reason === 'non-member',
    ),
    'b rejected the non-member message',
  );
});
