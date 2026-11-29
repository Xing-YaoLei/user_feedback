import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCluster } from './harness.ts';
import { installDropRules } from './faults.ts';

test('a dropped manifest stalls the round; retry recovers without losing facts', () => {
  const cluster = createCluster({
    views: [
      { view: 'v1', members: ['a', 'b', 'c'] },
      { view: 'v2', members: ['a', 'b', 'c'] },
    ],
  });
  cluster.publish('a', { n: 1 });
  cluster.publish('b', { n: 2 });
  cluster.drain();

  const { rules } = installDropRules(cluster.transport);
  // Drop every manifest from `c`, so the manager never sees all manifests.
  rules.push({ kind: 'manifest', from: 'c', round: 1 });

  const first = cluster.manager.requestSwitch();
  cluster.drain();

  // The round cannot complete: survivors are frozen, no sealed set, no acks.
  assert.equal(cluster.manager.outcome!.ok, false);
  assert.equal(cluster.manager.roundPhase, 'collecting-manifests');
  for (const id of ['a', 'b', 'c']) {
    assert.equal(cluster.node(id).currentStatus, 'switching', `${id} frozen`);
    assert.deepEqual(
      cluster.node(id).deliveredSeqs,
      [1, 2],
      `${id} old-view deliveries unchanged`,
    );
  }

  // Deterministic stall detection, then retry with a new round number.
  cluster.manager.tick('manifest lost');
  cluster.drain();
  assert.equal(cluster.manager.roundPhase, 'failed');
  for (const id of ['a', 'b', 'c']) {
    assert.equal(cluster.node(id).currentStatus, 'halted', `${id} halted`);
  }

  rules.length = 0;
  const second = cluster.manager.retry();
  assert.equal(second.round, first.round + 1);
  cluster.drain();

  const outcome = cluster.manager.outcome!;
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  assert.deepEqual(outcome.sealed!.deliveredSeqs, [1, 2]);
  for (const id of ['a', 'b', 'c']) {
    assert.equal(cluster.node(id).currentView, 'v2');
    const oldView = cluster.delivered
      .get(id)!
      .filter((record) => record.view === 'v1')
      .map((record) => record.seq);
    assert.deepEqual(
      oldView,
      [1, 2],
      `${id} kept its old deliveries, no repeats`,
    );
    assert.deepEqual(
      cluster.node(id).sealedViews.get('v1')!.deliveredSeqs,
      [1, 2],
      `${id} sealed the same old-view ending`,
    );
  }
});

test('a survivor that crashed mid-round restores and completes via retry', () => {
  const cluster = createCluster({
    views: [
      { view: 'v1', members: ['a', 'b'] },
      { view: 'v2', members: ['a', 'b'] },
    ],
  });
  cluster.publish('a', { n: 1 });
  cluster.publish('b', { n: 2 });
  cluster.drain();

  const { rules } = installDropRules(cluster.transport);
  // b processes the switch request and freezes, but its manifest is lost.
  rules.push({ kind: 'manifest', from: 'b', round: 1 });

  const first = cluster.manager.requestSwitch();
  cluster.drain();
  assert.equal(cluster.manager.outcome!.ok, false);
  assert.equal(cluster.node('b').currentStatus, 'switching');

  // Crash b right after freezing, then restore it from its snapshot.
  cluster.crashAndRestore('b');
  assert.equal(cluster.node('b').currentStatus, 'switching');

  cluster.manager.tick('b stalled');
  cluster.drain();
  assert.equal(cluster.node('a').currentStatus, 'halted');
  assert.equal(cluster.node('b').currentStatus, 'halted');

  rules.length = 0;
  const retry = cluster.manager.retry();
  assert.equal(retry.round, first.round + 1);
  cluster.drain();

  const outcome = cluster.manager.outcome!;
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  assert.deepEqual(outcome.acks, ['a', 'b']);
  assert.deepEqual(outcome.sealed!.deliveredSeqs, [1, 2]);
  for (const id of ['a', 'b']) {
    assert.equal(cluster.node(id).currentView, 'v2', `${id} opened v2`);
    assert.deepEqual(
      cluster.node(id).sealedViews.get('v1')!.deliveredSeqs,
      [1, 2],
      `${id} sealed 1,2 exactly once`,
    );
  }
});

test('a stale abort is ignored and an old round cannot open a newer view', () => {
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

  rules.length = 0;
  cluster.manager.retry();
  cluster.drain();
  assert.equal(cluster.manager.outcome!.ok, true);
  assert.equal(cluster.manager.outcome!.round, 2);

  // An abort for round 1 must not touch a node that is now in v2.
  cluster.transport.send('__trusted_manager__', 'a', {
    kind: 'round-abort',
    round: 1,
    view: 'v1',
    reason: 'late',
  });
  cluster.drain();
  assert.equal(cluster.node('a').currentView, 'v2');
  assert.equal(cluster.node('a').currentStatus, 'normal');
  assert.ok(
    cluster.node('a').events.some(
      (e) => e.type === 'rejected' && e.reason === 'abort-stale-round',
    ),
    'a rejected the stale abort',
  );
});

test('a stale open-view for a superseded round cannot open the new view', () => {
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

  rules.length = 0;
  cluster.manager.retry();
  cluster.drain();
  assert.equal(cluster.manager.outcome!.ok, true);
  assert.equal(cluster.node('a').currentView, 'v2');

  // A forged open-view for round 1 (an "old round answer") must be refused.
  const sealed = cluster.node('a').sealedViews.get('v1')!;
  cluster.transport.send('__trusted_manager__', 'a', {
    kind: 'open-view',
    round: 1,
    fromView: 'v1',
    newView: 'v2',
    sealedDigest: sealed.digest,
    survivors: ['a', 'b'],
  });
  cluster.drain();
  assert.equal(cluster.node('a').currentView, 'v2', 'still in v2');
  assert.equal(cluster.node('a').currentStatus, 'normal');
  assert.ok(
    cluster.node('a').events.some(
      (e) =>
        e.type === 'rejected' &&
        (e.reason === 'open-stale-round' ||
          e.reason === 'open-no-sealed-round'),
    ),
    'a refused the old round open-view',
  );
});
