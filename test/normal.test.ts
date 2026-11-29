import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCluster } from './harness.ts';

test('normal phase delivers contiguous messages in order on every member', () => {
  const cluster = createCluster({
    views: [{ view: 'v1', members: ['a', 'b', 'c'] }],
  });
  for (let i = 0; i < 5; i += 1) {
    cluster.publish('a', { n: i });
  }
  cluster.drain();

  for (const id of ['a', 'b', 'c']) {
    const log = cluster.delivered.get(id)!;
    assert.deepEqual(
      log.map((record) => record.seq),
      [1, 2, 3, 4, 5],
      `${id} should have delivered 1..5 in order`,
    );
    assert.deepEqual(
      cluster.node(id).deliveredSeqs,
      [1, 2, 3, 4, 5],
      `${id} deliveredSeqs`,
    );
  }
});

test('a gap is staged, not delivered, until the gap fills', () => {
  const cluster = createCluster({
    views: [{ view: 'v1', members: ['a', 'b'] }],
  });
  // Publish 1 and 2, but deliver 2 to b only after 1 has been dropped for b.
  const seq1 = cluster.publish('a', { n: 1 });
  cluster.drain();
  assert.equal(seq1, 1);

  // Now make b miss seq 2 by intercepting that one send.
  let dropped = false;
  cluster.transport.intercept((from, to, message) => {
    const msg = message as { kind?: string; seq?: number };
    if (from === 'a' && to === 'b' && msg.kind === 'view-message' && msg.seq === 2) {
      dropped = true;
      return false;
    }
    return true;
  });
  cluster.publish('a', { n: 2 });
  cluster.publish('a', { n: 3 });
  cluster.drain();

  assert.equal(dropped, true, 'seq 2 was dropped for b');
  assert.deepEqual(cluster.node('a').deliveredSeqs, [1, 2, 3]);
  assert.deepEqual(cluster.node('b').deliveredSeqs, [1], 'b staged 3');
  const bEvents = cluster.node('b').events.filter((e) => e.type === 'stage');
  assert.deepEqual(
    bEvents.map((e) => (e as { seq: number }).seq),
    [3],
    'b staged seq 3, waiting for 2',
  );
});

test('allocator binds each sequence number to one payload', () => {
  const cluster = createCluster({
    views: [{ view: 'v1', members: ['a'] }],
  });
  cluster.publish('a', { n: 1 });
  cluster.drain();
  const allocator = cluster.manager.allocatorFor('v1');
  const digest = allocator.bindingFor(1);
  assert.ok(digest, 'seq 1 has a binding');
  assert.equal(allocator.verify(1, digest as string), true);
  assert.equal(allocator.verify(1, 'deadbeef'), false);
});
