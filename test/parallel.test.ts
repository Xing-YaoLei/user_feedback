import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeHarness } from './helpers.ts';
import type { ConfigValue } from '../src/types.ts';

/**
 * Parallel release mode: two disjoint instance groups are rolled out at the
 * same time. Admission is checked across every batch of the new request; a
 * release that collides with another release — even only in a batch that has
 * not started yet, or with an instance still rolling back — is rejected with
 * the owning release named. Receipts and health reports are attributed per
 * release, install id and generation, and one release's rollback does not
 * disturb the other's observation window.
 */

const A_CANDIDATE: ConfigValue = { feature: { enabled: true, rollout: 25 } };
const B_CANDIDATE: ConfigValue = { feature: { enabled: true, rollout: 75 } };
const A_ORIGINAL: ConfigValue = { group: 'a', version: 1 };
const B_ORIGINAL: ConfigValue = { group: 'b', version: 1 };
const C_ORIGINAL: ConfigValue = { group: 'c', version: 1 };
const D_ORIGINAL: ConfigValue = { group: 'd', version: 1 };
const E_ORIGINAL: ConfigValue = { group: 'e', version: 1 };

function makeParallelHarness() {
  return makeHarness({
    parallel: true,
    instances: { a: A_ORIGINAL, b: B_ORIGINAL, c: C_ORIGINAL, d: D_ORIGINAL, e: E_ORIGINAL },
    start: 0,
  });
}

function startFirst(h: ReturnType<typeof makeParallelHarness>): string {
  return h.controller.startRelease({
    releaseId: 'rel-a',
    candidate: A_CANDIDATE,
    batches: [['a'], ['b']],
    observationMs: 1_000,
    minValidSamples: 1,
    successRatio: 1,
  });
}

function startSecond(h: ReturnType<typeof makeParallelHarness>): string {
  return h.controller.startRelease({
    releaseId: 'rel-b',
    candidate: B_CANDIDATE,
    batches: [['d'], ['e']],
    observationMs: 1_000,
    minValidSamples: 1,
    successRatio: 1,
  });
}

test('parallel: disjoint releases are both admitted; a later-batch collision is rejected with attribution', () => {
  const h = makeParallelHarness();
  h.autoReport();

  const first = startFirst(h);
  const second = startSecond(h);

  // Neither release superseded the other; both are active at once.
  assert.deepEqual(h.controller.activeReleaseIds, ['rel-a', 'rel-b']);
  assert.equal(h.controller.explain(first).status, 'running');
  assert.equal(h.controller.explain(second).status, 'running');
  assert.equal(h.controller.explain(first).active, true);
  assert.equal(h.controller.explain(second).active, true);

  // A third release whose batch 0 is free but whose batch 1 hits 'b' —
  // planned for rel-a's batch 1, which has not started yet — is rejected,
  // and the rejection names the instance and its owning release.
  assert.throws(
    () =>
      h.controller.startRelease({
        releaseId: 'rel-c',
        candidate: { feature: { enabled: true, rollout: 50 } },
        batches: [['c'], ['b']],
        observationMs: 1_000,
        minValidSamples: 1,
        successRatio: 1,
      }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /release "rel-c" rejected/);
      assert.match(error.message, /instance "b" is occupied by release "rel-a"/);
      assert.match(error.message, /planned for batch 1, which has not started/);
      // The collision is only about 'b'; the free batch-0 instance is not blamed.
      assert.ok(!error.message.includes('"c" is occupied'));
      return true;
    },
  );

  // The rejected release was never recorded, and its free instance 'c' stays
  // available to everyone else.
  assert.ok(!h.controller.listReleaseIds().includes('rel-c'));

  // A release colliding with a currently observing batch is rejected too.
  assert.throws(
    () =>
      h.controller.startRelease({
        releaseId: 'rel-d',
        candidate: { feature: { enabled: true, rollout: 60 } },
        batches: [['a']],
        observationMs: 1_000,
        minValidSamples: 1,
        successRatio: 1,
      }),
    /instance "a" is occupied by release "rel-a" \(batch 0 is observing\)/,
  );

  // The instances nobody took can still start their own release in parallel.
  const third = h.controller.startRelease({
    releaseId: 'rel-c2',
    candidate: { feature: { enabled: true, rollout: 50 } },
    batches: [['c']],
    observationMs: 1_000,
    minValidSamples: 1,
    successRatio: 1,
  });
  assert.deepEqual(h.controller.activeReleaseIds, ['rel-a', 'rel-b', 'rel-c2']);
  assert.equal(h.controller.explain(third).status, 'running');
});

test('parallel: one release rolls back to per-instance configs while the other finishes undisturbed', () => {
  const h = makeParallelHarness();
  // 'a' reports unhealthy; every other instance is healthy.
  h.autoReport({ healthy: (instanceId) => instanceId !== 'a' });

  const first = startFirst(h);
  const second = startSecond(h);

  // While both releases observe, a report for a rel-b instance is routed to
  // rel-b (not to rel-a) and accepted there.
  const dInstall = h.controller.explain(second).batches[0].instances[0];
  const routed = h.controller.reportHealth({
    instanceId: 'd',
    generation: dInstall.generation,
    installId: dInstall.installId,
    seq: 2,
    healthy: true,
  });
  assert.equal(routed.accepted, true);

  // A report for an instance whose batch has not started yet is refused with
  // a note naming its release and batch.
  const planned = h.controller.reportHealth({
    instanceId: 'b',
    generation: 1,
    installId: 'whatever',
    seq: 1,
    healthy: true,
  });
  assert.equal(planned.accepted, false);
  assert.equal(planned.reason, 'unknown-instance');
  assert.match(planned.note ?? '', /batch 1 of release "rel-a", which has not started/);

  // t=1000: both batch-0 windows close. rel-a fails on 'a' and rolls back;
  // rel-b passes and opens batch 1 with a fresh window.
  h.clock.advance(1_000);
  const tick = h.controller.tick();
  assert.deepEqual(
    tick.releases!.map((entry) => [entry.releaseId, entry.releaseStatus]),
    [
      ['rel-a', 'failed'],
      ['rel-b', 'running'],
    ],
  );

  const firstView = h.controller.explain(first);
  assert.equal(firstView.status, 'failed');
  assert.deepEqual(
    firstView.batches.map((batch) => batch.status),
    ['failed', 'skipped'],
  );
  // The rollback used the instance's own replaced config, and it settled.
  assert.deepEqual(firstView.restoreSummary.restored, ['a']);
  assert.deepEqual(h.adapter('a').snapshot().config, A_ORIGINAL);
  // 'b' was never installed: its batch was skipped before opening.
  assert.deepEqual(h.adapter('b').snapshot().config, B_ORIGINAL);
  assert.equal(h.adapter('b').snapshot().owner.kind, 'initial');

  // rel-b's second window started at the decision time and keeps timing
  // while rel-a is rolling back.
  const secondMid = h.controller.explain(second);
  assert.equal(secondMid.status, 'running');
  assert.equal(secondMid.batches[0].status, 'passed');
  assert.equal(secondMid.batches[1].status, 'observing');
  assert.equal(secondMid.batches[1].window.openedAt, 1_000);
  assert.equal(secondMid.batches[1].window.closesAt, 2_000);

  // t=2000: rel-b's second window closes and the release completes.
  h.clock.advance(1_000);
  const finalTick = h.controller.tick();
  assert.deepEqual(
    finalTick.releases!.map((entry) => [entry.releaseId, entry.releaseStatus]),
    [['rel-b', 'succeeded']],
  );
  const secondView = h.controller.explain(second);
  assert.equal(secondView.status, 'succeeded');
  assert.deepEqual(
    secondView.batches.map((batch) => batch.status),
    ['passed', 'passed'],
  );
  assert.deepEqual(h.adapter('d').snapshot().config, B_CANDIDATE);
  assert.deepEqual(h.adapter('e').snapshot().config, B_CANDIDATE);
  assert.deepEqual(h.controller.activeReleaseIds, []);
});

test('parallel: an instance stays occupied while its rollback is in flight, and frees up when it settles', () => {
  const h = makeParallelHarness();
  h.autoReport({ healthy: () => false });

  const first = h.controller.startRelease({
    releaseId: 'rel-a',
    candidate: A_CANDIDATE,
    batches: [['a']],
    observationMs: 100,
    minValidSamples: 1,
    successRatio: 1,
  });

  // Hold the restore receipt so the rollback is sent but not settled.
  h.adapter('a').beginHold();
  h.clock.advance(100);
  h.controller.tick();
  assert.equal(h.controller.explain(first).status, 'failed');
  assert.deepEqual(h.controller.explain(first).restoreSummary.awaitingRestoreReceipt, ['a']);

  // While the restore receipt is outstanding, 'a' is still occupied — even a
  // release whose other batches are free is rejected as a whole.
  assert.throws(
    () =>
      h.controller.startRelease({
        releaseId: 'rel-b',
        candidate: B_CANDIDATE,
        batches: [['d'], ['a']],
        observationMs: 100,
        minValidSamples: 1,
        successRatio: 1,
      }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /instance "a" is occupied by release "rel-a"/);
      assert.match(error.message, /rollback sent, restore receipt outstanding/);
      return true;
    },
  );
  assert.ok(!h.controller.listReleaseIds().includes('rel-b'));

  // The restore receipt arrives; the rollback settles to the instance's own
  // previous config.
  for (const receipt of h.adapter('a').releaseHeld()) h.adapter('a').deliver(receipt);
  assert.deepEqual(h.controller.explain(first).restoreSummary.restored, ['a']);
  assert.deepEqual(h.adapter('a').snapshot().config, A_ORIGINAL);

  // Now 'a' is free and a release claiming it is admitted.
  const second = h.controller.startRelease({
    releaseId: 'rel-b',
    candidate: B_CANDIDATE,
    batches: [['d'], ['a']],
    observationMs: 100,
    minValidSamples: 1,
    successRatio: 1,
  });
  assert.equal(h.controller.explain(second).status, 'running');
  assert.deepEqual(h.controller.activeReleaseIds, ['rel-b']);
});

test('parallel: a parked rollback (install receipt missing) also occupies its instance', () => {
  const h = makeParallelHarness();
  // a's install receipt never arrives before the failure, so its rollback is
  // parked as awaiting-install-receipt.
  h.adapter('a').beginHold();
  const first = h.controller.startRelease({
    releaseId: 'rel-a',
    candidate: A_CANDIDATE,
    batches: [['a']],
    observationMs: 100,
    minValidSamples: 1,
    successRatio: 1,
  });
  h.clock.advance(100);
  h.controller.tick();
  assert.deepEqual(h.controller.explain(first).restoreSummary.awaitingInstallReceipt, ['a']);

  assert.throws(
    () =>
      h.controller.startRelease({
        releaseId: 'rel-b',
        candidate: B_CANDIDATE,
        batches: [['a']],
        observationMs: 100,
        minValidSamples: 1,
        successRatio: 1,
      }),
    /instance "a" is occupied by release "rel-a" \(rollback parked, waiting for its install receipt\)/,
  );

  // The install receipt lands, the parked restore fires and settles; only
  // then can another release take the instance.
  for (const receipt of h.adapter('a').releaseHeld()) h.adapter('a').deliver(receipt);
  for (const receipt of h.adapter('a').releaseHeld()) h.adapter('a').deliver(receipt);
  assert.deepEqual(h.controller.explain(first).restoreSummary.restored, ['a']);
  assert.deepEqual(h.adapter('a').snapshot().config, A_ORIGINAL);

  const second = h.controller.startRelease({
    releaseId: 'rel-b',
    candidate: B_CANDIDATE,
    batches: [['a']],
    observationMs: 100,
    minValidSamples: 1,
    successRatio: 1,
  });
  assert.equal(h.controller.explain(second).status, 'running');
});

test('parallel: receipts are attributed to their own release even after that release finished', () => {
  const h = makeParallelHarness();
  h.autoReport();

  const first = startFirst(h);
  const second = startSecond(h);

  // Both releases' installs confirmed against their own records, and each
  // release counts only its own samples.
  h.clock.advance(1_000);
  h.controller.tick();
  const firstView = h.controller.explain(first);
  const secondView = h.controller.explain(second);
  assert.equal(firstView.batches[0].live.confirmedInstalls, 1);
  assert.equal(firstView.batches[0].live.validSamples, 1);
  assert.equal(secondView.batches[0].live.confirmedInstalls, 1);
  assert.equal(secondView.batches[0].live.validSamples, 1);
  assert.equal(firstView.ignoredReceipts, 0);
  assert.equal(secondView.ignoredReceipts, 0);

  // Let both releases finish, then deliver a duplicate receipt for the first
  // release: it is attributed to rel-a's own bookkeeping, not to rel-b.
  h.clock.advance(1_000);
  h.controller.tick();
  assert.equal(h.controller.explain(first).status, 'succeeded');
  assert.equal(h.controller.explain(second).status, 'succeeded');

  const aRecord = firstView.batches[0].instances[0];
  h.controller.receiveReceipt({
    kind: 'install',
    ok: true,
    intent: aRecord.install.intent,
    instanceId: 'a',
    releaseId: first,
    installId: aRecord.installId,
    generation: aRecord.generation,
    replacedConfig: A_ORIGINAL,
    appliedAt: h.clock.now(),
    revision: 99,
  });
  assert.equal(h.controller.explain(first).ignoredReceipts, 1);
  assert.equal(h.controller.explain(second).ignoredReceipts, 0);
});

test('serial mode (default) still supersedes the running release', () => {
  const h = makeHarness({ instances: { a: A_ORIGINAL, d: D_ORIGINAL } });
  h.autoReport();
  const first = h.controller.startRelease({
    releaseId: 'rel-a',
    candidate: A_CANDIDATE,
    batches: [['a']],
    observationMs: 1_000,
    minValidSamples: 1,
    successRatio: 1,
  });
  const second = h.controller.startRelease({
    releaseId: 'rel-b',
    candidate: B_CANDIDATE,
    batches: [['d']],
    observationMs: 1_000,
    minValidSamples: 1,
    successRatio: 1,
  });
  assert.equal(h.controller.explain(first).status, 'superseded');
  assert.equal(h.controller.explain(second).status, 'running');
  assert.deepEqual(h.controller.activeReleaseIds, ['rel-b']);
});
