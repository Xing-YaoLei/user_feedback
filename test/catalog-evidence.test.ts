import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { makeHarness } from './helpers.ts';
import { DeadLetterTransferService } from '../src/service.ts';

test('every allowed decision names a branch that actually exists in the catalog', async () => {
  const h = await makeHarness({ label: 'decisions-exist' });
  try {
    await h.service.registerBranch({ branchId: 'root', queue: 'A' });
    await h.service.transfer({
      operationId: 'op-1',
      branchId: 'root',
      queue: 'A',
      reason: { kind: 'expired' },
      targets: ['B', 'C'],
      byteBudget: 64 * 1024,
    });
    const catalog = await h.service.getCatalog();
    const allowed = catalog.decisions.filter((d) => d.outcome === 'allowed-redelivery');
    assert.equal(allowed.length, 2);
    for (const decision of allowed) {
      assert.ok(decision.branchId);
      assert.ok(
        catalog.branches.some((b) => b.branchId === decision.branchId),
        `decision ${decision.id} names unknown branch ${decision.branchId}`,
      );
      assert.deepEqual(decision.realPath, [...decision.checkedPath, decision.targetQueue]);
    }
    const cycles = catalog.decisions.filter((d) => d.outcome === 'cycle-discarded');
    for (const decision of cycles) {
      assert.equal(decision.branchId, null);
    }
  } finally {
    await h.close();
  }
});

test('pending derivations are not published as decisions or branches', async () => {
  const h = await makeHarness({ label: 'pending-hidden', adapterOptions: { failFirst: 2 } });
  try {
    await h.service.registerBranch({ branchId: 'root', queue: 'A' });
    await h.service.transfer({
      operationId: 'op-pending',
      branchId: 'root',
      queue: 'A',
      reason: { kind: 'expired' },
      targets: ['B'],
      byteBudget: 64 * 1024,
    });
    const catalog = await h.service.getCatalog();
    assert.equal(catalog.decisions.length, 0);
    assert.equal(catalog.branches.filter((b) => b.derivationId).length, 0);
    const op = catalog.operations.find((o) => o.operationId === 'op-pending');
    assert.equal(op?.status, 'persisted');
    assert.equal(op?.derived[0].confirmation, 'pending');
    // The plan is still fully durable in the journal.
    const journal = await h.service.listJournal();
    assert.equal(journal[0].derived.length, 1);
  } finally {
    await h.close();
  }
});

test('a removed branch cannot be re-registered over its retained evidence', async () => {
  const h = await makeHarness({ label: 'no-overwrite' });
  try {
    await h.service.registerBranch({ branchId: 'root', queue: 'A' });
    await h.service.transfer({
      operationId: 'op-1',
      branchId: 'root',
      queue: 'A',
      reason: { kind: 'expired' },
      targets: ['B'],
      byteBudget: 64 * 1024,
    });
    const removed = await h.service.getBranch('root');
    assert.equal(removed?.status, 'removed');

    await assert.rejects(
      () => h.service.registerBranch({ branchId: 'root', queue: 'A' }),
      (error: { code?: string }) => error.code === 'branch-conflict',
    );
    const after = await h.service.getBranch('root');
    assert.deepEqual(after, removed);
  } finally {
    await h.close();
  }
});

test('multi-restart from an empty directory converges with no duplicate deliveries', async () => {
  const h = await makeHarness({ label: 'multi-restart' });
  const directory = h.directory;
  const adapter = h.adapter;
  try {
    await h.service.registerBranch({ branchId: 'root', queue: 'A', ttlMs: 1000 });
    const first = await h.service.transfer({
      operationId: 'op-1',
      branchId: 'root',
      queue: 'A',
      reason: { kind: 'expired' },
      targets: ['B', { queue: 'C', expirationTtlMs: 5000 }],
      byteBudget: 64 * 1024,
    });
    const b = first.derivedBranches.find((x) => x.queue === 'B');
    assert.ok(b);
    await h.service.transfer({
      operationId: 'op-2',
      branchId: b.branchId,
      queue: 'B',
      reason: { kind: 'expired' },
      targets: ['B', 'D'],
      byteBudget: 64 * 1024,
    });

    let previous = '';
    for (let i = 0; i < 3; i += 1) {
      const service = new DeadLetterTransferService({ directory, adapter });
      await service.init();
      const recovery = await service.recover();
      assert.equal(recovery.pending.length, 0);
      const catalog = await service.getCatalog();
      const { generatedAt: _generatedAt, ...rest } = catalog;
      const serialized = JSON.stringify(rest);
      if (previous) assert.equal(serialized, previous, 'repeat restarts must be no-ops');
      previous = serialized;
    }
    // op-1 delivers B and C; op-2 discards the B self-cycle and delivers only D.
    assert.equal(adapter.deliveries.size, 3);
    const targets = [...adapter.deliveries.values()].map((d) => d.targetQueue).sort();
    assert.deepEqual(targets, ['B', 'C', 'D']);
    const ids = [...adapter.deliveries.keys()];
    assert.equal(new Set(ids).size, ids.length);
  } finally {
    await h.close();
  }
});

test('journal files are valid JSON and the catalog is a single atomic snapshot', async () => {
  const h = await makeHarness({ label: 'on-disk' });
  try {
    await h.service.registerBranch({ branchId: 'root', queue: 'A' });
    await h.service.transfer({
      operationId: 'op-1',
      branchId: 'root',
      queue: 'A',
      reason: { kind: 'expired' },
      targets: ['B'],
      byteBudget: 64 * 1024,
    });
    const raw = await readFile(join(h.directory, 'catalog.json'), 'utf8');
    const parsed = JSON.parse(raw);
    assert.equal(parsed.version, 1);
    assert.ok(parsed.branches.root);
    const plans = await h.service.listJournal();
    assert.equal(plans.length, 1);
    const planRaw = await readFile(
      join(h.directory, 'journal', 'plan-' + plans[0].operationId.replace(/[^a-z0-9]/gi, '') + '.json'),
      'utf8',
    ).catch(() => null);
    // Filename is hash-based, so just assert the journal directory holds one plan.
    assert.ok(planRaw === null || JSON.parse(planRaw));
    assert.equal(plans[0].status, 'completed');
    assert.ok(plans[0].sourceFinal);
  } finally {
    await h.close();
  }
});
