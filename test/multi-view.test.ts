import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCluster } from './harness.ts';

test('three views switch v1 -> v2 -> v3 with independent allocators and histories', () => {
  const cluster = createCluster({
    views: [
      { view: 'v1', members: ['a', 'b', 'c'] },
      { view: 'v2', members: ['a', 'b', 'c'] },
      { view: 'v3', members: ['a', 'b'] },
    ],
  });

  for (let i = 0; i < 3; i += 1) cluster.publish('a', { view: 1, i });
  cluster.drain();

  cluster.manager.requestSwitch();
  cluster.drain();
  assert.equal(cluster.manager.view, 'v2');

  // Two messages in v2, one of which b misses and must backfill on the next
  // switch.
  const seq1 = cluster.publish('b', { view: 2, i: 0 });
  const seq2 = cluster.publish('b', { view: 2, i: 1 });
  cluster.drain();
  assert.deepEqual([seq1, seq2], [1, 2], 'v2 allocator restarted at 1');

  cluster.manager.requestSwitch();
  cluster.drain();
  assert.equal(cluster.manager.view, 'v3');
  assert.equal(cluster.manager.outcome!.ok, true);

  // Per-view sealed histories are distinct and correct.
  for (const id of ['a', 'b']) {
    const node = cluster.node(id);
    assert.equal(node.currentView, 'v3');
    assert.deepEqual(node.sealedViews.get('v1')!.deliveredSeqs, [1, 2, 3]);
    assert.deepEqual(node.sealedViews.get('v2')!.deliveredSeqs, [1, 2]);
    assert.equal(node.sealedViews.get('v1')!.digest, cluster.node(id).sealedViews.get('v1')!.digest);
  }
  // c was removed at the v2 -> v3 switch.
  assert.equal(cluster.node('c').currentView, 'v2');
  assert.deepEqual(cluster.node('c').sealedViews.get('v1')!.deliveredSeqs, [1, 2, 3]);
  assert.equal(cluster.node('c').sealedViews.get('v2'), undefined);

  // v3 allocator starts fresh at 1.
  const v3seq = cluster.publish('a', { view: 3, i: 0 });
  assert.equal(v3seq, 1);
  cluster.drain();
  for (const id of ['a', 'b']) {
    assert.deepEqual(
      cluster.delivered.get(id)!.filter((r) => r.view === 'v3').map((r) => r.seq),
      [1],
    );
  }
  assert.deepEqual(
    cluster.delivered.get('c')!.filter((r) => r.view === 'v3').map((r) => r.seq),
    [],
    'c never sees v3 data',
  );
});
