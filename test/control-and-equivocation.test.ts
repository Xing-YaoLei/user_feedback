import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCluster } from './harness.ts';
import { installDropRules } from './faults.ts';

test('control messages keep flowing while data is frozen; a second round is refused', () => {
  const cluster = createCluster({
    views: [
      { view: 'v1', members: ['a', 'b'] },
      { view: 'v2', members: ['a', 'b'] },
    ],
  });
  cluster.publish('a', { n: 1 });
  cluster.drain();

  const { rules } = installDropRules(cluster.transport);
  // Stall the round so `a` stays in the switching phase.
  rules.push({ kind: 'manifest', from: 'b' });

  cluster.manager.requestSwitch();
  cluster.drain();
  assert.equal(cluster.node('a').currentStatus, 'switching');

  // Old-view data arriving now is rejected, but does not disturb the round.
  cluster.transport.send('b', 'a', {
    kind: 'view-message',
    view: 'v1',
    seq: 2,
    sender: 'b',
    payload: { tag: 'op', body: { n: 2 } },
  });
  cluster.drain();
  assert.deepEqual(cluster.node('a').deliveredSeqs, [1], 'no new delivery');
  assert.ok(
    cluster.node('a').events.some(
      (e) => e.type === 'rejected' && e.reason === 'data-frozen',
    ),
    'old-view data rejected while switching',
  );

  // A duplicate of the *same* round while it is still in flight is ignored.
  cluster.transport.send('__trusted_manager__', 'a', {
    kind: 'switch-request',
    round: 1,
    fromView: 'v1',
    newView: 'v2',
    survivors: ['a', 'b'],
    removed: [],
    highWater: 1,
  });
  cluster.drain();
  assert.ok(
    cluster.node('a').events.some(
      (e) => e.type === 'rejected' && e.reason === 'duplicate-switch',
    ),
    'duplicate same-round request was ignored',
  );
  // A strictly older round is refused as stale.
  cluster.transport.send('__trusted_manager__', 'a', {
    kind: 'switch-request',
    round: 0,
    fromView: 'v1',
    newView: 'v0',
    survivors: ['a', 'b'],
    removed: [],
    highWater: 1,
  });
  cluster.drain();
  assert.ok(
    cluster.node('a').events.some(
      (e) => e.type === 'rejected' && e.reason === 'stale-round',
    ),
    'older round request was refused',
  );
});

test('a forged manifest with a mismatched digest is rejected by the manager', () => {
  const cluster = createCluster({
    views: [
      { view: 'v1', members: ['a', 'b'] },
      { view: 'v2', members: ['a', 'b'] },
    ],
  });
  cluster.publish('a', { n: 1 });
  cluster.drain();

  const { rules } = installDropRules(cluster.transport);
  rules.push({ kind: 'manifest', from: 'b', round: 1 });
  cluster.manager.requestSwitch();
  cluster.drain();

  // Let b's forged manifest through while keeping b's real one dropped.
  rules.length = 0;
  // A forged manifest: `b` claims seq 1 is a different payload than it is.
  cluster.transport.send('b', '__trusted_manager__', {
    kind: 'manifest',
    round: 1,
    view: 'v1',
    manifest: {
      node: 'b',
      fromView: 'v1',
      round: 1,
      entries: [
        { view: 'v1', seq: 1, digest: 'ffffffffffffffffffffffffffffffff' },
      ],
      delivered: [1],
    },
  });
  cluster.drain();
  // The manager detected equivocation and failed the round.
  assert.equal(cluster.manager.roundPhase, 'failed');
  assert.match(cluster.manager.outcome!.reason ?? '', /bound to two payloads/);
});

test('a payload only a removed survivor held is reported lost for survivors', () => {
  const cluster = createCluster({
    views: [
      { view: 'v1', members: ['a', 'b', 'c'] },
      { view: 'v2', members: ['a', 'b'] },
    ],
  });
  const { rules } = installDropRules(cluster.transport);
  // seq 1 is published by c and reaches only c; a and b never see it.
  rules.push({ kind: 'view-message', from: 'c', to: 'a', seq: 1 });
  rules.push({ kind: 'view-message', from: 'c', to: 'b', seq: 1 });
  cluster.publish('c', { n: 1 });
  cluster.drain();

  assert.deepEqual(cluster.node('c').deliveredSeqs, [1], 'c is the only holder');
  assert.deepEqual(cluster.node('a').deliveredSeqs, []);
  assert.deepEqual(cluster.node('b').deliveredSeqs, []);

  rules.length = 0;
  const request = cluster.manager.requestSwitch();
  assert.deepEqual([...request.survivors], ['a', 'b']);
  cluster.drain();

  const outcome = cluster.manager.outcome!;
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  // No survivor held seq 1 at freeze time, so it is explicitly lost even though
  // the (removed) node c had delivered it.
  assert.deepEqual(outcome.sealed!.lostSeqs, [1]);
  assert.deepEqual(outcome.sealed!.deliveredSeqs, []);
  for (const id of ['a', 'b']) {
    assert.ok(
      cluster.node(id).sealedViews.get('v1')!.lostSeqs.includes(1),
      `${id} records seq 1 as lost`,
    );
    assert.deepEqual(
      cluster.delivered.get(id)!.filter((r) => r.view === 'v1'),
      [],
      `${id} application saw nothing for v1`,
    );
  }
});

test('a survivor acking a different delivered order is rejected by the manager', () => {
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
  rules.push({ kind: 'seal-ack', from: 'b', round: 1 });
  cluster.manager.requestSwitch();
  cluster.drain();
  assert.equal(cluster.manager.roundPhase, 'waiting-acks');

  // b's real ack was dropped. Forge it with the right prefix/count but a wrong
  // delivery digest; the manager must refuse to open the view.
  rules.length = 0;
  cluster.transport.send('b', '__trusted_manager__', {
    kind: 'seal-ack',
    round: 1,
    view: 'v1',
    node: 'b',
    prefixSeq: 2,
    tailDigest: 'not-the-right-digest',
    unionDigest: 'irrelevant',
    deliveredCount: 2,
  });
  cluster.drain();

  assert.equal(cluster.manager.roundPhase, 'failed');
  assert.match(
    cluster.manager.outcome!.reason ?? '',
    /different delivered sequence/,
  );
  assert.equal(cluster.node('a').currentView, 'v1', 'v2 never opened');
});
