import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCluster } from './harness.ts';
import { installDropRules } from './faults.ts';

test('a message no survivor holds at freeze time is explicitly lost, not delivered', () => {
  const cluster = createCluster({
    views: [
      { view: 'v1', members: ['a', 'b', 'c'] },
      { view: 'v2', members: ['a', 'b', 'c'] },
    ],
  });
  const { rules } = installDropRules(cluster.transport);

  // seq 1 is allocated by the trusted manager but no survivor ever receives it
  // (simulating an allocation whose sender crashed before delivering). This is
  // the only way a number can be "allocated but held by nobody".
  const ghost = cluster.manager.publish('a', 'v1', { tag: 'op', body: { n: 1 } });
  assert.equal(ghost.seq, 1);
  // seq 2 reaches everyone.
  cluster.publish('a', { n: 2 });
  cluster.drain();

  // Nobody holds seq 1. All three hold seq 2 but cannot deliver it (gap at 1).
  for (const id of ['a', 'b', 'c']) {
    assert.deepEqual(cluster.node(id).deliveredSeqs, [], `${id} delivered none`);
  }

  rules.length = 0;
  const request = cluster.manager.requestSwitch();
  assert.equal(request.highWater, 2);
  cluster.drain();

  const outcome = cluster.manager.outcome!;
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  // seq 1 was allocated but held by nobody: explicitly lost.
  assert.deepEqual(outcome.sealed!.lostSeqs, [1]);
  // seq 2 was held by everyone: must be delivered, never lost.
  assert.deepEqual(outcome.sealed!.deliveredSeqs, [2]);

  for (const id of ['a', 'b', 'c']) {
    const sealed = cluster.node(id).sealedViews.get('v1')!;
    assert.deepEqual(sealed.lostSeqs, [1], `${id} records seq 1 as lost`);
    assert.deepEqual(sealed.deliveredSeqs, [2], `${id} delivers seq 2`);
    // Precisely the surviving payloads reached the application.
    const log = cluster.delivered
      .get(id)!
      .filter((r) => r.view === 'v1')
      .map((r) => r.seq);
    assert.deepEqual(log, [2], `${id} application saw exactly seq 2`);
  }

  // Note: normal in-order delivery means seq 2 is *staged* until seq 1
  // resolves. Because seq 1 is declared lost, the surviving payload must be
  // flushed to the application at seal time. Confirm it actually got delivered
  // rather than staying stuck behind the hole.
  assert.equal(cluster.delivered.get('a')!.length, 1);
});

test('a lost message held by exactly one survivor is recovered from that survivor', () => {
  const cluster = createCluster({
    views: [
      { view: 'v1', members: ['a', 'b'] },
      { view: 'v2', members: ['a', 'b'] },
    ],
  });
  const { rules } = installDropRules(cluster.transport);
  // b never sees seq 1, a does.
  rules.push({ kind: 'view-message', from: 'a', to: 'b', seq: 1 });
  cluster.publish('a', { n: 1 });
  cluster.drain();
  assert.deepEqual(cluster.node('a').deliveredSeqs, [1]);
  assert.deepEqual(cluster.node('b').deliveredSeqs, []);

  rules.length = 0;
  cluster.manager.requestSwitch();
  cluster.drain();

  const outcome = cluster.manager.outcome!;
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  assert.deepEqual(outcome.sealed!.lostSeqs, [], 'nobody lost seq 1');
  assert.deepEqual(outcome.sealed!.deliveredSeqs, [1]);
  assert.deepEqual(
    cluster.delivered.get('b')!.map((r) => [r.view, r.seq]),
    [['v1', 1]],
    'b backfilled seq 1 from a',
  );
});

test('a message that arrives after the seal and is outside the frozen union is ignored', () => {
  const cluster = createCluster({
    views: [
      { view: 'v1', members: ['a', 'b'] },
      { view: 'v2', members: ['a', 'b'] },
    ],
  });
  const { rules } = installDropRules(cluster.transport);
  // Delay a's seq 1 to b until after the switch is fully done.
  rules.push({ kind: 'view-message', from: 'a', to: 'b', seq: 1 });

  cluster.publish('a', { n: 1 });
  cluster.drain();

  // a is the only holder of seq 1. Capture that message so we can re-deliver it
  // after the seal.
  const late = cluster.transport;
  void late;

  rules.length = 0;
  cluster.manager.requestSwitch();
  cluster.drain();
  assert.equal(cluster.manager.outcome!.ok, true);
  assert.deepEqual(cluster.manager.outcome!.sealed!.lostSeqs, []);
  assert.deepEqual(cluster.manager.outcome!.sealed!.deliveredSeqs, [1]);
  assert.deepEqual(cluster.delivered.get('b')!.map((r) => r.seq), [1]);

  // Now deliver a stale old-view message with a seq outside the sealed union.
  // It was never allocated, so fabricate one that looks legitimate in shape.
  cluster.transport.send('a', 'b', {
    kind: 'view-message',
    view: 'v1',
    seq: 99,
    sender: 'a',
    payload: { tag: 'op', body: { n: 'ghost' } },
  });
  cluster.drain();

  // b is now in v2 and must not apply v1 data at all.
  assert.equal(cluster.node('b').currentView, 'v2');
  const bLog = cluster.delivered.get('b')!;
  assert.deepEqual(
    bLog.map((r) => [r.view, r.seq]),
    [['v1', 1]],
    'the ghost message never entered the application',
  );
  assert.ok(
    cluster.node('b').events.some(
      (e) =>
        e.type === 'rejected' &&
        (e.reason === 'data-frozen' || e.reason === 'stale-view'),
    ),
    'b rejected old-view data after opening the new view',
  );
});
