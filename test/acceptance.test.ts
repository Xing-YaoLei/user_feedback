import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCluster } from './harness.ts';
import { installDropRules } from './faults.ts';

/**
 * The canonical acceptance scenario for the task:
 *
 *   - one survivor (`a`) has already delivered an old-view message;
 *   - another (`b`) has only *staged* it (received out of order, not delivered);
 *   - a third (`c`) is removed by the trusted manager.
 *
 * After the switch, the surviving nodes' *actual delivery sequences for the old
 * view* must be identical, each old message must appear exactly once, and the
 * new view must not open until that shared ending is sealed.
 */
test('acceptance: delivered + staged + removed => identical old-view delivery, no repeats', () => {
  const cluster = createCluster({
    views: [
      { view: 'v1', members: ['a', 'b', 'c'] },
      { view: 'v2', members: ['a', 'b'] },
    ],
  });
  const { rules } = installDropRules(cluster.transport);

  // `a` and `c` hold seq 1; `b` never receives it.
  rules.push({ kind: 'view-message', from: 'a', to: 'b', seq: 1 });
  cluster.publish('a', { seq: 1 });
  // `c` publishes seq 2; `b` never receives it either, so `b` has a gap.
  rules.push({ kind: 'view-message', from: 'c', to: 'b', seq: 2 });
  cluster.publish('c', { seq: 2 });
  // `a` publishes seq 3; now everyone receives it; `b` stages it behind 1,2.
  cluster.publish('a', { seq: 3 });
  cluster.drain();

  // Preconditions of the scenario.
  assert.deepEqual(cluster.node('a').deliveredSeqs, [1, 2, 3], 'a delivered all');
  assert.deepEqual(cluster.node('b').deliveredSeqs, [], 'b delivered nothing yet');
  const bStaged = cluster
    .node('b')
    .events.filter((e) => e.type === 'stage')
    .map((e) => (e as { seq: number }).seq);
  assert.deepEqual(bStaged, [3], 'b has seq 3 staged (not delivered)');
  assert.deepEqual(cluster.node('c').deliveredSeqs, [1, 2, 3], 'c delivered all');

  // Switch. `c` is removed, so only `a` and `b` are survivors.
  const request = cluster.manager.requestSwitch();
  assert.deepEqual([...request.survivors], ['a', 'b']);
  assert.deepEqual([...request.removed], ['c']);
  rules.length = 0;
  cluster.drain();

  const outcome = cluster.manager.outcome!;
  assert.equal(outcome.ok, true, JSON.stringify(outcome));

  // 1) The actual old-view sequences the applications saw are identical.
  const oldSeqs = (id: string) =>
    cluster.delivered
      .get(id)!
      .filter((record) => record.view === 'v1')
      .map((record) => record.seq);
  assert.deepEqual(oldSeqs('a'), [1, 2, 3], 'a application order');
  assert.deepEqual(oldSeqs('b'), [1, 2, 3], 'b application order');

  // 2) No old-view message appears twice anywhere.
  for (const id of ['a', 'b']) {
    const seqs = oldSeqs(id);
    assert.equal(new Set(seqs).size, seqs.length, `${id} no duplicate old seq`);
  }

  // 3) Both survivors sealed the same old-view ending, and it matches the union.
  const aSealed = cluster.node('a').sealedViews.get('v1')!;
  const bSealed = cluster.node('b').sealedViews.get('v1')!;
  assert.deepEqual(aSealed.deliveredSeqs, [1, 2, 3]);
  assert.deepEqual(bSealed.deliveredSeqs, [1, 2, 3]);
  assert.equal(aSealed.digest, bSealed.digest, 'identical sealed digest');
  assert.equal(aSealed.digest, outcome.sealed!.digest);
  assert.deepEqual(outcome.sealed!.lostSeqs, [], 'nothing was lost');

  // 4) Neither survivor is still holding a different prefix: both are in v2.
  assert.equal(cluster.node('a').currentView, 'v2');
  assert.equal(cluster.node('b').currentView, 'v2');

  // 5) The removed node never participated and stayed in the old view.
  assert.equal(cluster.node('c').currentView, 'v1');
  assert.equal(cluster.node('c').currentStatus, 'normal');
  assert.equal(cluster.node('c').sealedViews.get('v1'), undefined);
});
