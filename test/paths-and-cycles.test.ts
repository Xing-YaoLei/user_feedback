import test from 'node:test';
import assert from 'node:assert/strict';
import { branchByQueue, makeHarness } from './helpers.ts';

/** The part of a summary that the cycle rule could plausibly confuse with a path. */
function shapeOf(summary: ReadonlyArray<{ queue: string; reasonKind: string; count: number }>) {
  return summary.map(({ reasonKind, count }) => ({ reasonKind, count }));
}

test('explicit rejection opens a new path and may re-enter a visited queue', async () => {
  const h = await makeHarness({ label: 'rejection' });
  try {
    await h.service.registerBranch({ branchId: 'root', queue: 'A' });
    const first = await h.transfer({ branchId: 'root', queue: 'A', targets: ['B'] });
    const b = branchByQueue(first.derivedBranches, 'B');
    assert.deepEqual(b.realPath, ['A', 'B']);

    const second = await h.transfer({ branchId: b.branchId, queue: 'B', targets: ['C'] });
    const c = branchByQueue(second.derivedBranches, 'C');
    assert.deepEqual(c.realPath, ['A', 'B', 'C']);

    // B -> A would be a cycle under automatic expiry, but an explicit rejection
    // opens a new path and is allowed to re-enter A.
    const third = await h.transfer({
      branchId: c.branchId,
      queue: 'C',
      reason: { kind: 'explicit-rejection', detail: 'poison message' },
      targets: ['A'],
    });
    assert.equal(third.cycles.length, 0);
    const backToA = branchByQueue(third.derivedBranches, 'A');
    assert.deepEqual(backToA.realPath, ['C', 'A']);
    assert.equal(backToA.lastDecision?.rule, 'explicit-rejection-opens-new-path');
    assert.equal(backToA.lastDecision?.reentryIntoVisitedQueue, true);
    // The cycle check still sees the pre-rejection path, which contained A; the
    // rejection rule is what makes re-entry legal rather than the target being absent.
    assert.equal(backToA.lastDecision?.targetOnPath, true);
    // The evidence retains the pre-rejection path, which still contained A.
    assert.deepEqual(backToA.lastDecision?.sourcePath, ['A', 'B', 'C']);
    assert.deepEqual(backToA.lastDecision?.checkedPath, ['A', 'B', 'C']);
  } finally {
    await h.close();
  }
});

test('automatic expiry to a queue on the current path is discarded with real-path evidence', async () => {
  const h = await makeHarness({ label: 'cycle' });
  try {
    await h.service.registerBranch({ branchId: 'root', queue: 'A' });
    const first = await h.transfer({ branchId: 'root', queue: 'A', targets: ['B'] });
    const b = branchByQueue(first.derivedBranches, 'B');
    const second = await h.transfer({ branchId: b.branchId, queue: 'B', targets: ['C'] });
    const c = branchByQueue(second.derivedBranches, 'C');

    const third = await h.transfer({ branchId: c.branchId, queue: 'C', targets: ['A'] });
    assert.equal(third.derivedBranches.length, 0);
    assert.equal(third.cycles.length, 1);
    const cycle = third.cycles[0];
    assert.equal(cycle.targetQueue, 'A');
    assert.equal(cycle.rule, 'automatic-expiry-target-on-current-path');
    // Real path, not a compressed summary, is the basis.
    assert.deepEqual(cycle.checkedPath, ['A', 'B', 'C']);
    assert.deepEqual(cycle.realPath, ['A', 'B', 'C', 'A']);
    assert.equal(cycle.repeatedAt, 0);
    assert.equal(cycle.repeatedQueue, 'A');

    // No branch is created for a discarded target.
    const catalog = await h.service.getCatalog();
    assert.equal(
      catalog.branches.filter((x) => x.realPath.join('/') === 'A/B/C/A').length,
      0,
    );
    const source = catalog.branches.find((x) => x.branchId === c.branchId);
    assert.equal(source?.cyclesObserved.length, 1);

    const decision = catalog.decisions.find(
      (d) => d.operationId === third.operationId && d.outcome === 'cycle-discarded',
    );
    assert.ok(decision);
    assert.equal(decision.decisionBasis, 'real-path');
    assert.deepEqual(decision.realPath, ['A', 'B', 'C', 'A']);
    assert.match(decision.explanation, /A -> B -> C -> A/);
  } finally {
    await h.close();
  }
});

test('cycle-only transfers keep the source active instead of removing it', async () => {
  const h = await makeHarness({ label: 'cycle-only' });
  try {
    await h.service.registerBranch({ branchId: 'root', queue: 'A' });
    const first = await h.transfer({ branchId: 'root', queue: 'A', targets: ['B'] });
    const b = branchByQueue(first.derivedBranches, 'B');

    const cycleOnly = await h.transfer({ branchId: b.branchId, queue: 'B', targets: ['B'] });
    assert.equal(cycleOnly.derivedBranches.length, 0);
    assert.equal(cycleOnly.cycles.length, 1);

    const source = await h.service.getBranch(b.branchId);
    assert.equal(source?.status, 'active');
    assert.equal(source?.removedAt, null);

    // The same branch can still be used for a valid later transfer.
    const later = await h.transfer({ branchId: b.branchId, queue: 'B', targets: ['C'] });
    assert.equal(later.derivedBranches.length, 1);
    assert.equal(later.derivedBranches[0].queue, 'C');
  } finally {
    await h.close();
  }
});

test('multi-target derivation is independent and de-duplicates the same target', async () => {
  const h = await makeHarness({ label: 'multi-target' });
  try {
    await h.service.registerBranch({ branchId: 'root', queue: 'A' });
    const result = await h.transfer({
      branchId: 'root',
      queue: 'A',
      targets: ['B', 'C', 'B', { queue: 'C' }, 'D'],
    });
    assert.deepEqual(
      result.derivedBranches.map((b) => b.queue).sort(),
      ['B', 'C', 'D'],
    );
    // Each branch derives from the same parent state (path [A]) independently.
    for (const branch of result.derivedBranches) {
      assert.deepEqual(branch.realPath, ['A', branch.queue]);
      assert.deepEqual(branch.lastDecision?.checkedPath, ['A']);
      assert.deepEqual(branch.summary, result.derivedBranches[0].summary);
    }
    // Same target is accepted by the target adapter exactly once.
    assert.equal(h.adapter.deliveries.size, 3);
  } finally {
    await h.close();
  }
});

test('identical summaries on different paths do not share cycle conclusions', async () => {
  const h = await makeHarness({ label: 'summary-collision' });
  try {
    await h.service.registerBranch({ branchId: 'left', queue: 'A' });
    await h.service.registerBranch({ branchId: 'right', queue: 'C' });

    const leftStep = await h.transfer({ branchId: 'left', queue: 'A', targets: ['B'] });
    const leftB = branchByQueue(leftStep.derivedBranches, 'B');
    const rightStep = await h.transfer({ branchId: 'right', queue: 'C', targets: ['B'] });
    const rightB = branchByQueue(rightStep.derivedBranches, 'B');

    // Both B branches carry one expiry count; the summary is deliberately
    // indistinguishable by shape, so only the real path can drive the rule.
    assert.deepEqual(
      shapeOf(rightB.summary),
      shapeOf(leftB.summary),
    );
    assert.deepEqual(leftB.realPath, ['A', 'B']);
    assert.deepEqual(rightB.realPath, ['C', 'B']);

    // From A->B, target A is on the path: cycle.
    const left = await h.transfer({ branchId: leftB.branchId, queue: 'B', targets: ['A'] });
    assert.equal(left.derivedBranches.length, 0);
    assert.equal(left.cycles.length, 1);

    // From C->B, the same target A is absent from the path: allowed.
    const right = await h.transfer({ branchId: rightB.branchId, queue: 'B', targets: ['A'] });
    assert.equal(right.cycles.length, 0);
    assert.equal(right.derivedBranches.length, 1);
    assert.deepEqual(right.derivedBranches[0].realPath, ['C', 'B', 'A']);
  } finally {
    await h.close();
  }
});
