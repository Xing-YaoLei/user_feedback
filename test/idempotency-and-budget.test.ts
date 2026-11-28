import test from 'node:test';
import assert from 'node:assert/strict';
import { makeHarness } from './helpers.ts';
import { DeadLetterError, type StateCatalog } from '../src/index.ts';

/** Catalog contents without the wall-clock `generatedAt` stamp. */
function stableCatalog(catalog: StateCatalog): string {
  const { generatedAt: _generatedAt, ...rest } = catalog;
  return JSON.stringify(rest);
}

test('reusing an operationId with identical content replays the original plan', async () => {
  const h = await makeHarness({ label: 'idempotent-replay' });
  try {
    await h.service.registerBranch({ branchId: 'root', queue: 'A' });
    const request = {
      operationId: 'op-fixed',
      branchId: 'root',
      queue: 'A',
      reason: { kind: 'expired' as const },
      targets: ['B', 'C'] as const,
      byteBudget: 32 * 1024,
    };
    const first = await h.service.transfer(request);
    const firstBytes = JSON.stringify(first.plan);
    const deliveriesAfterFirst = h.adapter.deliveries.size;

    const second = await h.service.transfer(request);
    assert.equal(second.replayed, true);
    // Same plan, byte for byte: same derivation ids, paths, timestamps.
    assert.equal(JSON.stringify(second.plan), firstBytes);
    assert.deepEqual(
      second.derivedBranches.map((b) => b.branchId),
      first.derivedBranches.map((b) => b.branchId),
    );
    // The target adapter saw no second delivery for the same derivation ids.
    assert.equal(h.adapter.deliveries.size, deliveriesAfterFirst);
  } finally {
    await h.close();
  }
});

test('reusing an operationId with different content is a conflict and changes nothing', async () => {
  const h = await makeHarness({ label: 'conflict' });
  try {
    await h.service.registerBranch({ branchId: 'root', queue: 'A' });
    await h.service.transfer({
      operationId: 'op-1',
      branchId: 'root',
      queue: 'A',
      reason: { kind: 'expired' },
      targets: ['B'],
      byteBudget: 32 * 1024,
    });
    const before = stableCatalog(await h.service.getCatalog());

    await assert.rejects(
      () =>
        h.service.transfer({
          operationId: 'op-1',
          branchId: 'root',
          queue: 'A',
          reason: { kind: 'expired' },
          targets: ['C'],
          byteBudget: 32 * 1024,
        }),
      (error: unknown) => error instanceof DeadLetterError && error.code === 'operation-conflict',
    );

    assert.deepEqual(stableCatalog(await h.service.getCatalog()), before);
    assert.equal(h.adapter.deliveries.size, 1);
  } finally {
    await h.close();
  }
});

test('byte budget overshoot leaves the source branch byte-for-byte unchanged', async () => {
  const h = await makeHarness({ label: 'budget' });
  try {
    await h.service.registerBranch({ branchId: 'root', queue: 'A', ttlMs: 12_345 });
    const before = JSON.stringify(await h.service.getBranch('root'));

    await assert.rejects(
      () =>
        h.service.transfer({
          operationId: 'op-budget',
          branchId: 'root',
          queue: 'A',
          reason: { kind: 'expired' },
          targets: ['B', 'C'],
          // Far smaller than any derived metadata payload.
          byteBudget: 64,
        }),
      (error: unknown) => error instanceof DeadLetterError && error.code === 'byte-budget-exceeded',
    );

    const after = JSON.stringify(await h.service.getBranch('root'));
    assert.equal(after, before);
    assert.equal(h.adapter.deliveries.size, 0);
    // No journal entry and no operation record were created.
    assert.equal((await h.service.listJournal()).length, 0);
    const catalog = await h.service.getCatalog();
    assert.equal(catalog.operations.length, 0);
  } finally {
    await h.close();
  }
});

test('a budget that admits one target but not another still leaves the source untouched', async () => {
  const h = await makeHarness({ label: 'budget-partial' });
  try {
    await h.service.registerBranch({ branchId: 'root', queue: 'A' });
    // Measure the size of a single-target metadata payload, then derive a budget
    // that is large enough for one target but not both by using a long queue name.
    const probe = await h.service.transfer({
      operationId: 'probe',
      branchId: 'root',
      queue: 'A',
      reason: { kind: 'expired' },
      targets: ['B'],
      byteBudget: 64 * 1024,
    });
    const oneTargetBytes = probe.plan.derived[0].metadataBytes;
    await h.service.registerBranch({ branchId: 'root2', queue: 'A' });

    const longQueue = 'q'.repeat(400);
    await assert.rejects(
      () =>
        h.service.transfer({
          operationId: 'op-long',
          branchId: 'root2',
          queue: 'A',
          reason: { kind: 'expired' },
          targets: ['B', longQueue],
          byteBudget: oneTargetBytes + 32,
        }),
      (error: unknown) => error instanceof DeadLetterError && error.code === 'byte-budget-exceeded',
    );
    const after = await h.service.getBranch('root2');
    assert.equal(after?.reasonLog.length, 0);
    assert.equal(after?.summary.length, 0);
    assert.equal(after?.ttlMs, null);
  } finally {
    await h.close();
  }
});

test('a budget exactly at the metadata size is accepted', async () => {
  const h = await makeHarness({ label: 'budget-exact' });
  try {
    // Probe and measured request use equal-length ids so the derived metadata
    // has exactly the same byte size; only the budget differs.
    await h.service.registerBranch({ branchId: 'r1', queue: 'A' });
    await h.service.registerBranch({ branchId: 'r2', queue: 'A' });
    const probe = await h.service.transfer({
      operationId: 'probe',
      branchId: 'r1',
      queue: 'A',
      reason: { kind: 'expired' },
      targets: ['B'],
      byteBudget: 64 * 1024,
    });
    const exact = probe.plan.derived[0].metadataBytes;
    const result = await h.service.transfer({
      operationId: 'opexa',
      branchId: 'r2',
      queue: 'A',
      reason: { kind: 'expired' },
      targets: ['B'],
      byteBudget: exact,
    });
    assert.equal(result.plan.derived[0].metadataBytes, exact);
    assert.equal(result.derivedBranches.length, 1);
  } finally {
    await h.close();
  }
});

test('unknown branch, queue mismatch and removed branch are refused', async () => {
  const h = await makeHarness({ label: 'guards' });
  try {
    await assert.rejects(
      () =>
        h.service.transfer({
          operationId: 'x',
          branchId: 'missing',
          queue: 'A',
          reason: { kind: 'expired' },
          targets: ['B'],
          byteBudget: 1024,
        }),
      (error: unknown) => error instanceof DeadLetterError && error.code === 'unknown-branch',
    );

    await h.service.registerBranch({ branchId: 'root', queue: 'A' });
    await assert.rejects(
      () =>
        h.service.transfer({
          operationId: 'y',
          branchId: 'root',
          queue: 'WRONG',
          reason: { kind: 'expired' },
          targets: ['B'],
          byteBudget: 1024,
        }),
      (error: unknown) => error instanceof DeadLetterError && error.code === 'queue-mismatch',
    );

    const result = await h.service.transfer({
      operationId: 'z',
      branchId: 'root',
      queue: 'A',
      reason: { kind: 'expired' },
      targets: ['B'],
      byteBudget: 4096,
    });
    assert.equal(result.sourceBranch.status, 'removed');

    await assert.rejects(
      () =>
        h.service.transfer({
          operationId: 'w',
          branchId: 'root',
          queue: 'A',
          reason: { kind: 'expired' },
          targets: ['C'],
          byteBudget: 4096,
        }),
      (error: unknown) => error instanceof DeadLetterError && error.code === 'branch-removed',
    );
  } finally {
    await h.close();
  }
});
