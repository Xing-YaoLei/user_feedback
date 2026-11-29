import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCluster } from './harness.ts';
import { installDropRules } from './faults.ts';

test('backfill requests are peer-to-peer and only verified payloads are applied', () => {
  const cluster = createCluster({
    views: [
      { view: 'v1', members: ['a', 'b'] },
      { view: 'v2', members: ['a', 'b'] },
    ],
  });
  const { rules } = installDropRules(cluster.transport);
  // b misses seq 1 and seq 2.
  rules.push({ kind: 'view-message', from: 'a', to: 'b', seq: 1 });
  rules.push({ kind: 'view-message', from: 'a', to: 'b', seq: 2 });
  cluster.publish('a', { n: 1 });
  cluster.publish('a', { n: 2 });
  cluster.publish('a', { n: 3 });
  cluster.drain();

  assert.deepEqual(cluster.node('b').deliveredSeqs, []);
  rules.length = 0;
  cluster.manager.requestSwitch();
  cluster.drain();

  assert.equal(cluster.manager.outcome!.ok, true);
  assert.deepEqual(cluster.node('b').sealedViews.get('v1')!.deliveredSeqs, [
    1, 2, 3,
  ]);

  // b asked a for exactly the payloads it lacked, and applied them.
  const requests = cluster.node('b').events.filter(
    (e) => e.type === 'backfill-request',
  );
  const asked = requests.flatMap((e) => (e as { seqs: number[] }).seqs);
  assert.deepEqual([...asked].sort((x, y) => x - y), [1, 2]);
  for (const request of requests) {
    assert.equal((request as { to: string }).to, 'a', 'asked the peer');
  }
  const applied = cluster.node('b').events.filter(
    (e) => e.type === 'backfill-applied',
  );
  assert.ok(applied.length > 0, 'b recorded applied backfill');
  assert.ok(
    cluster.node('b').pendingSeqs.length === 0,
    'b has nothing pending once sealed',
  );

  // a served b, and delivered nothing new itself (it already had 1..3).
  const served = cluster.node('a').events.filter(
    (e) => e.type === 'backfill-served',
  );
  assert.ok(served.length > 0, 'a served the backfill request');
  assert.deepEqual(
    cluster.delivered.get('a')!.map((r) => [r.view, r.seq]),
    [
      ['v1', 1],
      ['v1', 2],
      ['v1', 3],
    ],
    'a never repeated an old-view delivery',
  );
});

test('a backfill response with the wrong payload is rejected and the round fails', () => {
  const cluster = createCluster({
    views: [
      { view: 'v1', members: ['a', 'b'] },
      { view: 'v2', members: ['a', 'b'] },
    ],
  });
  const { rules } = installDropRules(cluster.transport);
  rules.push({ kind: 'view-message', from: 'a', to: 'b', seq: 1 });
  cluster.publish('a', { n: 1 });
  cluster.drain();
  assert.deepEqual(cluster.node('b').deliveredSeqs, []);

  rules.length = 0;
  // Corrupt b's backfill-request path by intercepting a's response and
  // replacing it with a forged payload for seq 1.
  let forged = false;
  cluster.transport.intercept((from, to, message) => {
    const msg = message as { kind?: string; payloads?: unknown[] };
    if (from === 'a' && to === 'b' && msg.kind === 'backfill-response') {
      if (!forged) {
        forged = true;
        cluster.transport.send('a', 'b', {
          kind: 'backfill-response',
          round: 1,
          view: 'v1',
          responder: 'a',
          payloads: [
            {
              kind: 'view-message',
              view: 'v1',
              seq: 1,
              sender: 'a',
              payload: { tag: 'op', body: { n: 'forged' } },
            },
          ],
        });
        return false;
      }
    }
    return true;
  });

  cluster.manager.requestSwitch();
  cluster.drain();

  // b refused the forged payload, never delivered a wrong seq 1, and the round
  // could not complete.
  assert.deepEqual(cluster.node('b').deliveredSeqs, [], 'nothing forged delivered');
  assert.ok(
    cluster.node('b').events.some((e) => e.type === 'conflict'),
    'b flagged the forged payload',
  );
  assert.notEqual(cluster.manager.roundPhase, 'opened');
});
