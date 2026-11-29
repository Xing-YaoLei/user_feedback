import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCluster } from './harness.ts';

test('a clean switch opens the next view only after all survivors seal', () => {
  const cluster = createCluster({
    views: [
      { view: 'v1', members: ['a', 'b', 'c'] },
      { view: 'v2', members: ['a', 'b', 'c'] },
    ],
  });
  for (let i = 0; i < 4; i += 1) cluster.publish('a', { n: i });
  cluster.drain();

  const request = cluster.manager.requestSwitch();
  assert.equal(request.round, 1);
  assert.equal(request.fromView, 'v1');
  assert.equal(request.newView, 'v2');
  assert.deepEqual([...request.survivors], ['a', 'b', 'c']);
  assert.deepEqual([...request.removed], []);
  assert.equal(request.highWater, 4);

  cluster.drain();

  const outcome = cluster.manager.outcome!;
  assert.equal(outcome.ok, true, `outcome: ${JSON.stringify(outcome)}`);
  assert.deepEqual(outcome.sealed!.deliveredSeqs, [1, 2, 3, 4]);
  assert.deepEqual(outcome.sealed!.lostSeqs, []);
  assert.deepEqual(outcome.acks, ['a', 'b', 'c']);
  assert.equal(cluster.manager.view, 'v2');

  for (const id of ['a', 'b', 'c']) {
    const node = cluster.node(id);
    assert.equal(node.currentView, 'v2', `${id} opened v2`);
    assert.equal(node.currentStatus, 'normal');
    const sealed = node.sealedViews.get('v1');
    assert.ok(sealed, `${id} recorded a sealed v1`);
    assert.deepEqual(sealed!.deliveredSeqs, [1, 2, 3, 4]);
    assert.deepEqual(sealed!.lostSeqs, []);
  }

  // The sealed digest is identical on every survivor and the manager.
  const digests = ['a', 'b', 'c'].map(
    (id) => cluster.node(id).sealedViews.get('v1')!.digest,
  );
  assert.equal(new Set(digests).size, 1);
  assert.equal(digests[0], outcome.sealed!.digest);

  // The new view starts its own allocator at 1.
  const seq = cluster.publish('b', { n: 'v2-first' });
  assert.equal(seq, 1, 'v2 allocator is independent and starts at 1');
  cluster.drain();
  for (const id of ['a', 'b', 'c']) {
    assert.equal(cluster.node(id).currentView, 'v2');
    assert.deepEqual(cluster.node(id).deliveredSeqs, [1]);
  }
});

test('switching to a smaller survivor set removes non-survivors', () => {
  const cluster = createCluster({
    views: [
      { view: 'v1', members: ['a', 'b', 'c'] },
      { view: 'v2', members: ['a', 'c'] },
    ],
  });
  for (let i = 0; i < 3; i += 1) cluster.publish('a', { n: i });
  cluster.drain();

  const request = cluster.manager.requestSwitch();
  assert.deepEqual([...request.survivors], ['a', 'c']);
  assert.deepEqual([...request.removed], ['b']);
  cluster.drain();

  const outcome = cluster.manager.outcome!;
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  assert.deepEqual(outcome.acks, ['a', 'c']);

  const b = cluster.node('b');
  // A removed node is never contacted by the manager, so it simply never
  // learns about the switch and stays in the old view.
  assert.equal(b.currentStatus, 'normal');
  assert.equal(b.currentView, 'v1');
  assert.equal(b.round, null);
  assert.deepEqual(b.deliveredSeqs, [1, 2, 3], 'b delivered before removal');
  assert.equal(
    b.sealedViews.get('v1'),
    undefined,
    'b never agrees on a v1 ending',
  );

  for (const id of ['a', 'c']) {
    assert.equal(cluster.node(id).currentView, 'v2');
    assert.deepEqual(cluster.node(id).sealedViews.get('v1')!.deliveredSeqs, [
      1, 2, 3,
    ]);
  }
});
