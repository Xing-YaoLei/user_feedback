import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCluster } from './harness.ts';
import { installDropRules } from './faults.ts';
import { digestPayload } from '../src/digest.ts';

/**
 * The required end-to-end scenario:
 *
 *   - `a` delivered old-view message 1
 *   - `b` only staged old-view message 1 (its delivery was lost on the wire)
 *   - `c` held message 1 too but is removed by the manager
 *
 * After the switch, both survivors must have the *same* delivered sequence for
 * the old view, message 1 must appear exactly once, and the removed node's
 * knowledge flows to the survivors through backfill.
 */
test('delivered / staged / removed: survivors converge on the same old-view ending', () => {
  const cluster = createCluster({
    views: [
      { view: 'v1', members: ['a', 'b', 'c'] },
      { view: 'v2', members: ['a', 'b'] },
    ],
  });
  const { rules } = installDropRules(cluster.transport);

  // `b` never receives message 1 directly from `a`.
  rules.push({ kind: 'view-message', from: 'a', to: 'b', seq: 1 });
  // `c` receives message 1 (so it holds it) but is removed before the switch.
  cluster.publish('a', { n: 1 });
  cluster.drain();

  assert.deepEqual(cluster.node('a').deliveredSeqs, [1], 'a delivered 1');
  assert.deepEqual(cluster.node('b').deliveredSeqs, [], 'b missed 1');
  assert.deepEqual(cluster.node('c').deliveredSeqs, [1], 'c delivered 1');

  // Now publish a second message from `c` that only `c` and `a` see; `b` misses
  // it too, so `b` has a real gap to backfill from a peer and from the removed
  // node. `c` is about to be removed, so it is the source of a payload only it
  // and `a` hold.
  rules.push({ kind: 'view-message', from: 'c', to: 'b', seq: 2 });
  cluster.publish('c', { n: 2 });
  cluster.drain();

  assert.deepEqual(cluster.node('a').deliveredSeqs, [1, 2], 'a delivered 1,2');
  assert.deepEqual(cluster.node('b').deliveredSeqs, [], 'b still missing 1,2');
  assert.deepEqual(cluster.node('c').deliveredSeqs, [1, 2], 'c delivered 1,2');

  // b's staged inventory is empty because it never saw seq 2 either. Make b
  // stage something by delivering a later message out of order: publish 3 from
  // `a` and let it reach b, which stages it behind the missing 1 and 2.
  cluster.publish('a', { n: 3 });
  cluster.drain();
  const staged = cluster.node('b').events.filter((e) => e.type === 'stage');
  assert.deepEqual(
    staged.map((e) => (e as { seq: number }).seq),
    [3],
    'b staged seq 3 out of order',
  );

  // Switch: survivors are a,b. c is removed.
  const request = cluster.manager.requestSwitch();
  assert.deepEqual([...request.survivors], ['a', 'b']);
  assert.deepEqual([...request.removed], ['c']);
  assert.equal(request.highWater, 3);
  cluster.drain();

  const outcome = cluster.manager.outcome!;
  assert.equal(outcome.ok, true, `outcome: ${JSON.stringify(outcome)}`);
  assert.deepEqual(outcome.sealed!.deliveredSeqs, [1, 2, 3]);
  assert.deepEqual(outcome.sealed!.lostSeqs, []);
  assert.deepEqual(outcome.acks, ['a', 'b']);

  // Both survivors see exactly the same old-view payloads, in the same order,
  // each exactly once.
  const aLog = cluster.delivered.get('a')!;
  const bLog = cluster.delivered.get('b')!;
  const aOld = aLog.filter((r) => r.view === 'v1');
  const bOld = bLog.filter((r) => r.view === 'v1');
  let prefix: typeof aOld;
  if (aOld.length !== bOld.length) throw new Error('length mismatch');
  let k = 0;
  while (k < aOld.length && aOld[k].seq === bOld[k].seq) k += 1;
  prefix = aOld.slice(0, k);
  const aTail = aOld.slice(k);
  const bTail = bOld.slice(k);
  // Before the switch a delivered 1,2,3 in order; b delivered nothing. After
  // the switch both delivered the full sealed union 1,2,3. The union is the
  // same list; b's application saw 1,2,3 exactly once, and a's existing 1,2,3
  // is not repeated.
  assert.deepEqual(
    aOld.map((r) => r.seq),
    [1, 2, 3],
    'a delivered 1,2,3 once each',
  );
  assert.deepEqual(
    bOld.map((r) => r.seq),
    [1, 2, 3],
    'b delivered 1,2,3 once each during the switch',
  );
  // No duplicates anywhere.
  for (const log of [aLog, bLog]) {
    const seqs = log.filter((r) => r.view === 'v1').map((r) => r.seq);
    assert.equal(new Set(seqs).size, seqs.length, 'no duplicate old-view seq');
  }
  // The payload for seq 2, known only to removed node c and a, is intact.
  const bSeq2 = bOld.find((r) => r.seq === 2);
  assert.ok(bSeq2, 'b got seq 2');
  assert.deepEqual(bSeq2!.payload.body, { n: 2 });
  assert.equal(
    bSeq2!.digest,
    digestPayload({ tag: 'op', body: { n: 2 } }),
    'payload digest survives backfill',
  );

  // The removed node is untouched and still in v1.
  assert.equal(cluster.node('c').currentView, 'v1');
  assert.equal(cluster.node('c').currentStatus, 'normal');
});

test('a node that already delivered everything does not re-deliver old messages', () => {
  const cluster = createCluster({
    views: [
      { view: 'v1', members: ['a', 'b'] },
      { view: 'v2', members: ['a', 'b'] },
    ],
  });
  const { rules } = installDropRules(cluster.transport);
  rules.push({ kind: 'view-message', from: 'a', to: 'b', seq: 2 });
  cluster.publish('a', { n: 1 });
  cluster.publish('a', { n: 2 });
  cluster.drain();

  assert.deepEqual(cluster.node('a').deliveredSeqs, [1, 2]);
  assert.deepEqual(cluster.node('b').deliveredSeqs, [1]);

  cluster.manager.requestSwitch();
  cluster.drain();
  assert.equal(cluster.manager.outcome!.ok, true);

  assert.deepEqual(
    cluster.delivered.get('a')!.map((r) => [r.view, r.seq]),
    [
      ['v1', 1],
      ['v1', 2],
    ],
    'a did not repeat seq 1/2 at seal time',
  );
  assert.deepEqual(
    cluster.delivered.get('b')!.map((r) => [r.view, r.seq]),
    [
      ['v1', 1],
      ['v1', 2],
    ],
    'b backfilled seq 2 exactly once',
  );
});
