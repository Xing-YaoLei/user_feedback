import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCluster } from './harness.ts';
import { installDropRules } from './faults.ts';
import type { DeliveredRecord } from '../src/survivor.ts';

/**
 * A tiny deterministic PRNG (mulberry32). Every fuzz seed is reproducible.
 */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function assertNoOldViewDuplicates(
  log: readonly DeliveredRecord[],
  view: string,
): void {
  const seqs = log.filter((r) => r.view === view).map((r) => r.seq);
  assert.equal(
    new Set(seqs).size,
    seqs.length,
    `duplicate old-view delivery: ${seqs.join(',')}`,
  );
}

/**
 * For many seeds: randomly drop individual payload sends, publish a batch,
 * then switch. Every survivor that completes the switch must:
 *   - have delivered every old-view payload that any survivor delivered,
 *   - never have delivered a payload twice,
 *   - agree on the exact same sealed sequence for the old view.
 */
test('randomized drops and interleavings always converge with no duplicates', () => {
  for (let seed = 1; seed <= 40; seed += 1) {
    const rand = rng(seed);
    const members = ['n0', 'n1', 'n2', 'n3'];
    const survivors = members.filter(() => rand() > 0.25);
    if (survivors.length < 2) survivors.push('n0', 'n1');
    const survivorSet = [...new Set(survivors)].slice(0, 3);

    const cluster = createCluster({
      views: [
        { view: 'v1', members },
        { view: 'v2', members: survivorSet },
      ],
    });
    const { rules } = installDropRules(cluster.transport);

    // Drop ~25% of individual payload sends at random.
    const dropSends = new Set<string>();
    cluster.transport.intercept((from, to, message) => {
      const msg = message as { kind?: string; seq?: number };
      if (msg.kind !== 'view-message') return true;
      const key = `${from}->${to}#${msg.seq}`;
      if (dropSends.has(key)) return false;
      if (rand() < 0.25) {
        dropSends.add(key);
        return false;
      }
      return true;
    });
    void rules;

    // Publish a handful of messages from random members.
    for (let i = 0; i < 6; i += 1) {
      const sender = members[Math.floor(rand() * members.length)];
      cluster.publish(sender, { seed, i });
    }
    cluster.drain();

    // Freeze and switch.
    const request = cluster.manager.requestSwitch();
    assert.deepEqual(
      [...request.survivors].sort(),
      [...survivorSet].sort(),
      `seed ${seed}: survivor set`,
    );
    cluster.drain();

    const outcome = cluster.manager.outcome!;
    if (!outcome.ok) {
      // If the manager declares the round failed (e.g. an unrecoverable
      // manifest fault), that is allowed; it must never open the view.
      assert.notEqual(cluster.manager.roundPhase, 'opened', `seed ${seed}`);
      continue;
    }

    assert.equal(cluster.manager.view, 'v2', `seed ${seed}: opened v2`);

    const sealedEndings = survivorSet.map(
      (id) => cluster.node(id).sealedViews.get('v1')!,
    );
    const first = sealedEndings[0];
    for (const sealed of sealedEndings) {
      assert.deepEqual(
        sealed.deliveredSeqs,
        first.deliveredSeqs,
        `seed ${seed}: survivors agree on the delivered old-view sequence`,
      );
      assert.deepEqual(
        sealed.lostSeqs,
        first.lostSeqs,
        `seed ${seed}: survivors agree on the lost set`,
      );
      assert.equal(
        sealed.digest,
        first.digest,
        `seed ${seed}: survivors agree on the sealed digest`,
      );
    }

    // Every allocated number is either delivered by everyone or explicitly
    // lost; the two sets are disjoint and together cover 1..highWater.
    const highWater = request.highWater;
    const deliveredSorted = [...first.deliveredSeqs].sort((a, b) => a - b);
    const lostSorted = [...first.lostSeqs].sort((a, b) => a - b);
    assert.equal(
      new Set(deliveredSorted).size,
      deliveredSorted.length,
      `seed ${seed}: delivered seqs unique`,
    );
    const overlap = deliveredSorted.filter((seq) => lostSorted.includes(seq));
    assert.deepEqual(overlap, [], `seed ${seed}: delivered and lost disjoint`);
    assert.deepEqual(
      [...deliveredSorted, ...lostSorted].sort((a, b) => a - b),
      Array.from({ length: highWater }, (_, i) => i + 1),
      `seed ${seed}: delivered + lost covers every allocated seq`,
    );

    // Any old-view payload delivered by any survivor must be in the sealed set,
    // and no survivor may deliver an old-view payload twice.
    const sealed = new Set(first.deliveredSeqs);
    const lost = new Set(first.lostSeqs);
    for (const id of survivorSet) {
      const log = cluster.delivered.get(id)!;
      assertNoOldViewDuplicates(log, 'v1');
      for (const record of log) {
        if (record.view !== 'v1') continue;
        assert.ok(
          sealed.has(record.seq),
          `seed ${seed}: ${id} delivered seq ${record.seq} outside the sealed union`,
        );
        assert.ok(
          !lost.has(record.seq),
          `seed ${seed}: ${id} delivered seq ${record.seq} that was marked lost`,
        );
      }
    }

    // Every survivor must have delivered the *entire* sealed union by the time
    // it opens v2 (the requirement that no survivor keeps a different prefix).
    for (const id of survivorSet) {
      const deliveredOld = new Set(
        cluster.delivered
          .get(id)!
          .filter((r) => r.view === 'v1')
          .map((r) => r.seq),
      );
      for (const seq of first.deliveredSeqs) {
        assert.ok(
          deliveredOld.has(seq),
          `seed ${seed}: ${id} is missing sealed seq ${seq}`,
        );
      }
    }
  }
});

test('randomized crash during a round still converges after retry', () => {
  for (let seed = 1; seed <= 20; seed += 1) {
    const rand = rng(seed * 7919);
    const members = ['a', 'b', 'c'];
    const cluster = createCluster({
      views: [
        { view: 'v1', members },
        { view: 'v2', members: ['a', 'b', 'c'].filter(() => rand() > 0.2) },
      ],
    });
    if (cluster.manager.configuredMembers('v2').length < 2) {
      // keep the test meaningful
      continue;
    }
    for (let i = 0; i < 4; i += 1) {
      const sender = members[Math.floor(rand() * members.length)];
      cluster.publish(sender, { seed, i });
    }
    cluster.drain();

    cluster.manager.requestSwitch();
    cluster.drain();

    // Crash one random survivor mid-round (or after it), then restore it and
    // retry if the round has not opened.
    if (!cluster.manager.outcome!.ok) {
      const survivorIds = [...cluster.manager.outcome!.acks];
      const victim =
        survivorIds.length > 0
          ? survivorIds[Math.floor(rand() * survivorIds.length)]
          : cluster.manager.configuredMembers('v2')[0];
      cluster.crashAndRestore(victim);
      cluster.manager.tick('seed crash');
      cluster.drain();
      cluster.manager.retry();
      cluster.drain();
    }

    // Heal any survivor that missed the (successful) open-view by re-sending the
    // same round's authorisation. This is an at-least-once control message, so
    // it must never duplicate an old-view delivery.
    let guard = 0;
    const expectedView = cluster.manager.outcome!.newView;
    while (
      cluster.manager.roundPhase === 'opened' &&
      cluster.manager
        .configuredMembers(expectedView)
        .some((id) => cluster.node(id).currentView !== expectedView) &&
      guard < 5
    ) {
      cluster.manager.retransmitOpen();
      cluster.drain();
      guard += 1;
    }

    const outcome = cluster.manager.outcome!;
    assert.equal(outcome.ok, true, `seed ${seed}: ${JSON.stringify(outcome)}`);
    for (const id of cluster.manager.configuredMembers('v2')) {
      assert.equal(cluster.node(id).currentView, 'v2', `seed ${seed}: ${id}`);
      const sealed = cluster.node(id).sealedViews.get('v1')!;
      assertNoOldViewDuplicates(cluster.delivered.get(id)!, 'v1');
      assert.ok(sealed, `seed ${seed}: ${id} sealed v1`);
    }
  }
});
