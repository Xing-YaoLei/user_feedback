import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCluster } from './harness.ts';

test('messages already queued before the switch request are part of the freeze', () => {
  const cluster = createCluster({
    views: [
      { view: 'v1', members: ['a', 'b'] },
      { view: 'v2', members: ['a', 'b'] },
    ],
  });

  // Publish, then immediately request a switch without draining. Both messages
  // are in the FIFO queue; data is ahead of the request, so it is delivered
  // (and thus frozen) before the survivor sees the switch.
  cluster.publish('a', { n: 1 });
  cluster.publish('a', { n: 2 });
  const request = cluster.manager.requestSwitch();
  cluster.drain();

  assert.equal(request.highWater, 2);
  const outcome = cluster.manager.outcome!;
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  assert.deepEqual(
    outcome.sealed!.deliveredSeqs,
    [1, 2],
    'both pre-switch messages are in the sealed union',
  );
  for (const id of ['a', 'b']) {
    assert.deepEqual(
      cluster.delivered
        .get(id)!
        .filter((r) => r.view === 'v1')
        .map((r) => r.seq),
      [1, 2],
      `${id} delivered both once`,
    );
  }
});

test('a message allocated after the switch starts cannot be published', () => {
  const cluster = createCluster({
    views: [
      { view: 'v1', members: ['a', 'b'] },
      { view: 'v2', members: ['a', 'b'] },
    ],
  });
  cluster.publish('a', { n: 1 });
  cluster.drain();

  cluster.manager.requestSwitch();
  cluster.drain(); // round completes, everyone is in v2

  // Publishing to v1 through the trusted manager is impossible: v1 is frozen
  // and v2 is active.
  assert.throws(
    () => cluster.manager.publish('a', 'v1', { tag: 'op', body: { n: 'late' } }),
    /frozen|not active/i,
  );

  // And the survivor itself only ever publishes in its current view.
  const seq = cluster.publish('a', { n: 'v2-first' });
  assert.equal(seq, 1, 'new view allocator starts at 1');
});
