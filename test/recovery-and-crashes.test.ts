import test from 'node:test';
import assert from 'node:assert/strict';
import { makeClock, makeHarness, removeDir } from './helpers.ts';
import { InMemoryTargetAdapter } from '../src/adapters/memory-target.ts';
import { DeadLetterTransferService, SimulatedCrashError } from '../src/service.ts';
import type { ServiceFailpoints } from '../src/types.ts';

async function freshService(directory: string, adapter: InMemoryTargetAdapter, failpoints?: ServiceFailpoints) {
  const service = new DeadLetterTransferService({
    directory,
    adapter,
    clock: makeClock(),
    failpoints,
  });
  await service.init();
  return service;
}

test('crash after journal write: restart replays the persisted plan and confirms it', async () => {
  const h = await makeHarness({ label: 'crash-journal', failpoints: { crashAfterJournalWrite: true } });
  let directory = h.directory;
  try {
    await h.service.registerBranch({ branchId: 'root', queue: 'A', ttlMs: 30_000 });
    await assert.rejects(
      () =>
        h.service.transfer({
          operationId: 'op-crash',
          branchId: 'root',
          queue: 'A',
          reason: { kind: 'expired' },
          targets: ['B', 'C'],
          byteBudget: 64 * 1024,
        }),
      (error: unknown) => error instanceof SimulatedCrashError,
    );
    // The plan is on disk even though nothing was applied.
    const journal = await h.service.listJournal();
    assert.equal(journal.length, 1);
    assert.equal(journal[0].operationId, 'op-crash');
    assert.equal(journal[0].derived.length, 2);
    assert.equal(h.adapter.deliveries.size, 0);

    // Restart with a fresh instance on the same directory, no crash failpoint.
    const adapter = new InMemoryTargetAdapter();
    const restarted = await freshService(directory, adapter);
    const recovery = await restarted.recover();
    assert.deepEqual(recovery.replayedPlans, ['op-crash']);
    assert.deepEqual(recovery.resumedOperations, ['op-crash']);
    assert.deepEqual(recovery.pending, []);

    for (const target of ['B', 'C']) {
      assert.ok(
        [...adapter.deliveries.values()].some((d) => d.targetQueue === target),
        `expected a delivery for ${target}`,
      );
    }
    const source = await restarted.getBranch('root');
    assert.equal(source?.status, 'removed');
  } finally {
    await h.close();
    await removeDir(directory);
  }
});

test('partial confirmation: restart resends only the unconfirmed branches', async () => {
  const h = await makeHarness({ label: 'crash-partial', failpoints: { crashAfterConfirmations: 1 } });
  const directory = h.directory;
  try {
    await h.service.registerBranch({ branchId: 'root', queue: 'A' });
    await assert.rejects(
      () =>
        h.service.transfer({
          operationId: 'op-partial',
          branchId: 'root',
          queue: 'A',
          reason: { kind: 'expired' },
          targets: ['B', 'C', 'D'],
          byteBudget: 64 * 1024,
        }),
      (error: unknown) => error instanceof SimulatedCrashError,
    );
    assert.equal(h.adapter.deliveries.size, 1);

    const journal = await h.service.listJournal();
    const confirmedIds = Object.entries(journal[0].confirmations)
      .filter(([, value]) => value.status === 'confirmed')
      .map(([key]) => key);
    assert.equal(confirmedIds.length, 1);

    const adapter = new InMemoryTargetAdapter();
    const restarted = await freshService(directory, adapter);
    const recovery = await restarted.recover();
    assert.deepEqual(recovery.resumedOperations, ['op-partial']);
    assert.equal(recovery.pending.length, 0);
    // Exactly the two branches without a durable receipt were re-sent.
    assert.equal(adapter.calls.length, 2);
    for (const call of adapter.calls) {
      assert.notEqual(call.derivationId, confirmedIds[0]);
    }
    const source = await restarted.getBranch('root');
    assert.equal(source?.status, 'removed');
  } finally {
    await h.close();
    await removeDir(directory);
  }
});

test('lost confirmation after target accept: restart replays the same derivation idempotently', async () => {
  const h = await makeHarness({ label: 'crash-accept', failpoints: { crashAfterAccepts: 1 } });
  const directory = h.directory;
  try {
    await h.service.registerBranch({ branchId: 'root', queue: 'A' });
    await assert.rejects(
      () =>
        h.service.transfer({
          operationId: 'op-accept',
          branchId: 'root',
          queue: 'A',
          reason: { kind: 'expired' },
          targets: ['B', 'C'],
          byteBudget: 64 * 1024,
        }),
      (error: unknown) => error instanceof SimulatedCrashError,
    );
    // B reached the target, but no confirmation was durable; C was never sent.
    assert.equal(h.adapter.deliveries.size, 1);
    const journal = await h.service.listJournal();
    assert.equal(Object.keys(journal[0].confirmations).length, 0);

    const adapter = h.adapter;
    const restarted = await freshService(directory, adapter);
    await restarted.recover();
    // B was re-sent with the same derivationId; the idempotent target did not duplicate.
    assert.equal(adapter.deliveries.size, 2);
    const bDelivery = [...adapter.deliveries.values()].find((d) => d.targetQueue === 'B');
    assert.equal(bDelivery?.attempts, 2);
    const source = await restarted.getBranch('root');
    assert.equal(source?.status, 'removed');
  } finally {
    await h.close();
    await removeDir(directory);
  }
});

test('transient target failure keeps the operation pending and the source draining until resumed', async () => {
  const h = await makeHarness({
    label: 'transient',
    adapterOptions: { failFirst: 2 },
  });
  try {
    await h.service.registerBranch({ branchId: 'root', queue: 'A' });
    const result = await h.service.transfer({
      operationId: 'op-retry',
      branchId: 'root',
      queue: 'A',
      reason: { kind: 'expired' },
      targets: ['B', 'C'],
      byteBudget: 64 * 1024,
    });
    assert.equal(result.pendingDerivationIds.length, 2);
    assert.equal(result.sourceBranch.status, 'draining');
    assert.equal(h.adapter.deliveries.size, 0);

    const resumed = await h.service.resume('op-retry');
    assert.equal(resumed.pendingDerivationIds.length, 0);
    assert.equal(resumed.sourceBranch.status, 'removed');
    assert.equal(h.adapter.deliveries.size, 2);
  } finally {
    await h.close();
  }
});

test('a draining source rejects a new transfer until the operation is resumed', async () => {
  const h = await makeHarness({ label: 'draining', adapterOptions: { failFirst: 2 } });
  try {
    await h.service.registerBranch({ branchId: 'root', queue: 'A' });
    await h.service.transfer({
      operationId: 'op-drain',
      branchId: 'root',
      queue: 'A',
      reason: { kind: 'expired' },
      targets: ['B'],
      byteBudget: 64 * 1024,
    });
    const source = await h.service.getBranch('root');
    assert.equal(source?.status, 'draining');

    await assert.rejects(
      () =>
        h.service.transfer({
          operationId: 'op-other',
          branchId: 'root',
          queue: 'A',
          reason: { kind: 'explicit-rejection' },
          targets: ['C'],
          byteBudget: 64 * 1024,
        }),
      (error: { code?: string }) => error.code === 'branch-draining',
    );
  } finally {
    await h.close();
  }
});

test('restart explains every branch, including removed sources and discarded cycles', async () => {
  const h = await makeHarness({ label: 'explain-restart' });
  const directory = h.directory;
  try {
    await h.service.registerBranch({ branchId: 'root', queue: 'A' });
    const first = await h.service.transfer({
      operationId: 'op-1',
      branchId: 'root',
      queue: 'A',
      reason: { kind: 'expired' },
      targets: ['B', 'C'],
      byteBudget: 64 * 1024,
    });
    const b = first.derivedBranches.find((x) => x.queue === 'B');
    assert.ok(b);
    // Cycle evidence is recorded on B, then B later expires into C.
    await h.service.transfer({
      operationId: 'op-2',
      branchId: b.branchId,
      queue: 'B',
      reason: { kind: 'expired' },
      targets: ['A', 'D'],
      byteBudget: 64 * 1024,
    });

    const adapter = new InMemoryTargetAdapter();
    const restarted = await freshService(directory, adapter);
    await restarted.recover();
    const catalog = await restarted.getCatalog();

    const removedSource = catalog.branches.find((x) => x.branchId === 'root');
    assert.equal(removedSource?.status, 'removed');
    assert.ok(removedSource?.explanation.includes('removed'));

    const bBranch = catalog.branches.find((x) => x.branchId === b.branchId);
    assert.ok(bBranch);
    assert.equal(bBranch.cyclesObserved.length, 1);
    assert.deepEqual(bBranch.cyclesObserved[0].checkedPath, ['A', 'B']);
    assert.deepEqual(bBranch.cyclesObserved[0].realPath, ['A', 'B', 'A']);
    assert.match(bBranch.cyclesObserved[0].outcome, /cycle-discarded/);

    const cycleDecision = catalog.decisions.find(
      (d) => d.outcome === 'cycle-discarded' && d.targetQueue === 'A',
    );
    assert.ok(cycleDecision);
    assert.deepEqual(cycleDecision.realPath, ['A', 'B', 'A']);

    const allowedD = catalog.decisions.find(
      (d) => d.outcome === 'allowed-redelivery' && d.targetQueue === 'D',
    );
    assert.ok(allowedD);
    assert.deepEqual(allowedD.realPath, ['A', 'B', 'D']);
    assert.equal(allowedD.decisionBasis, 'real-path');

    // Every branch whose real path contains a queue also answers the catalog
    // question "why was this allowed / why was it a cycle" with explicit evidence.
    for (const branch of catalog.branches) {
      if (branch.parentBranchId === null) continue;
      assert.ok(branch.lastDecision || branch.cyclesObserved.length > 0 || branch.removedAt);
    }
  } finally {
    await h.close();
    await removeDir(directory);
  }
});

test('interleaved concurrent transfers from different branches stay independent', async () => {
  const h = await makeHarness({ label: 'interleave' });
  try {
    await h.service.registerBranch({ branchId: 'p1', queue: 'A' });
    await h.service.registerBranch({ branchId: 'p2', queue: 'A' });
    const [r1, r2] = await Promise.all([
      h.service.transfer({
        operationId: 'op-i1',
        branchId: 'p1',
        queue: 'A',
        reason: { kind: 'expired' },
        targets: ['B', 'C'],
        byteBudget: 64 * 1024,
      }),
      h.service.transfer({
        operationId: 'op-i2',
        branchId: 'p2',
        queue: 'A',
        reason: { kind: 'expired' },
        targets: ['C', 'D'],
        byteBudget: 64 * 1024,
      }),
    ]);
    assert.equal(r1.derivedBranches.length, 2);
    assert.equal(r2.derivedBranches.length, 2);
    // Both parents were consumed; branches from each do not collide even though
    // both derive a C branch from the same queue.
    const catalog = await h.service.getCatalog();
    assert.equal(catalog.branches.find((x) => x.branchId === 'p1')?.status, 'removed');
    assert.equal(catalog.branches.find((x) => x.branchId === 'p2')?.status, 'removed');
    const ids = catalog.branches.map((x) => x.branchId);
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(h.adapter.deliveries.size, 4);
    // Every accepted delivery maps to exactly one catalog branch.
    assert.equal(h.adapter.deliveries.size, catalog.branches.filter((b) => b.derivationId).length);
  } finally {
    await h.close();
  }
});

test('concurrent transfers of the same branch consume it exactly once', async () => {
  const h = await makeHarness({ label: 'interleave-same' });
  try {
    await h.service.registerBranch({ branchId: 'p1', queue: 'A' });
    const settled = await Promise.allSettled([
      h.service.transfer({
        operationId: 'op-a',
        branchId: 'p1',
        queue: 'A',
        reason: { kind: 'expired' },
        targets: ['B'],
        byteBudget: 64 * 1024,
      }),
      h.service.transfer({
        operationId: 'op-b',
        branchId: 'p1',
        queue: 'A',
        reason: { kind: 'expired' },
        targets: ['C'],
        byteBudget: 64 * 1024,
      }),
    ]);
    const fulfilled = settled.filter((s) => s.status === 'fulfilled');
    const rejected = settled.filter((s) => s.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    const reason = (rejected[0] as PromiseRejectedResult).reason as { code?: string };
    assert.ok(reason.code === 'branch-removed' || reason.code === 'branch-draining');

    const catalog = await h.service.getCatalog();
    assert.equal(catalog.operations.length, 1);
    assert.equal(h.adapter.deliveries.size, 1);
  } finally {
    await h.close();
  }
});

test('crash after the final confirmation but before removal still completes on restart', async () => {
  const h = await makeHarness({ label: 'crash-final', failpoints: { crashAfterConfirmations: 1 } });
  const directory = h.directory;
  try {
    await h.service.registerBranch({ branchId: 'root', queue: 'A' });
    await assert.rejects(
      () =>
        h.service.transfer({
          operationId: 'op-final',
          branchId: 'root',
          queue: 'A',
          reason: { kind: 'expired' },
          targets: ['B'],
          byteBudget: 64 * 1024,
        }),
      (error: unknown) => error instanceof SimulatedCrashError,
    );
    const journal = await h.service.listJournal();
    // Every derivation is confirmed, yet the source removal never became durable.
    assert.equal(Object.values(journal[0].confirmations)[0].status, 'confirmed');
    assert.equal(journal[0].status, 'persisted');
    const drained = await h.service.getBranch('root');
    assert.equal(drained?.status, 'draining');

    const adapter = h.adapter;
    const restarted = await freshService(directory, adapter);
    const recovery = await restarted.recover();
    assert.deepEqual(recovery.resumedOperations, ['op-final']);
    // Nothing was re-sent: all confirmations were already durable.
    assert.equal(adapter.calls.length, 1);
    const source = await restarted.getBranch('root');
    assert.equal(source?.status, 'removed');
    const b = (await restarted.getCatalog()).branches.find((x) => x.queue === 'B');
    assert.equal(b?.status, 'active');
  } finally {
    await h.close();
    await removeDir(directory);
  }
});

test('a crash during a second operation does not disturb the first completed one', async () => {
  const h = await makeHarness({ label: 'two-ops', failpoints: { crashAfterConfirmations: 1 } });
  const directory = h.directory;
  try {
    await h.service.registerBranch({ branchId: 'root', queue: 'A' });
    // First operation completes cleanly by exhausting the failpoint counter
    // before it is set: failpoints apply per service instance, so run op-1 on a
    // separate instance with no failpoints.
    const clean = await freshService(directory, h.adapter);
    const firstResult = await clean.transfer({
      operationId: 'op-1',
      branchId: 'root',
      queue: 'A',
      reason: { kind: 'expired' },
      targets: ['B'],
      byteBudget: 64 * 1024,
    });
    const b = firstResult.derivedBranches[0];

    await assert.rejects(() =>
      h.service.transfer({
        operationId: 'op-2',
        branchId: b.branchId,
        queue: 'B',
        reason: { kind: 'expired' },
        targets: ['C', 'D'],
        byteBudget: 64 * 1024,
      }),
    );

    const adapter = new InMemoryTargetAdapter();
    const restarted = await freshService(directory, adapter);
    await restarted.recover();
    const catalog = await restarted.getCatalog();
    assert.equal(catalog.operations.find((o) => o.operationId === 'op-1')?.status, 'completed');
    assert.equal(catalog.operations.find((o) => o.operationId === 'op-2')?.status, 'completed');
    assert.equal(catalog.branches.find((x) => x.branchId === 'root')?.status, 'removed');
    assert.equal(catalog.branches.find((x) => x.branchId === b.branchId)?.status, 'removed');
  } finally {
    await h.close();
    await removeDir(directory);
  }
});
