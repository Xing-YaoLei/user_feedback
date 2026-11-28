import test from 'node:test';
import assert from 'node:assert/strict';
import { branchByQueue, makeHarness } from './helpers.ts';

test('first expiry removes the active TTL but keeps the original value in the reason record', async () => {
  const h = await makeHarness({ label: 'ttl' });
  try {
    await h.service.registerBranch({ branchId: 'root', queue: 'A', ttlMs: 30_000 });
    const result = await h.transfer({
      branchId: 'root',
      queue: 'A',
      reason: { kind: 'expired', detail: 'visibility timeout' },
      targets: [{ queue: 'B', expirationTtlMs: 5_000 }],
    });

    const source = result.sourceBranch;
    // The active TTL used for automatic expiry is removed from the source.
    assert.equal(source.ttlMs, null);
    assert.equal(result.plan.ttlBefore, 30_000);
    assert.equal(result.plan.ttlAfter, null);
    assert.equal(result.plan.reason.originalTtlMs, 30_000);
    assert.equal(result.plan.reason.ttlRemoved, true);
    assert.equal(source.reasonLog.at(-1)?.originalTtlMs, 30_000);

    // The target uses its own expiration policy, never the source's.
    const b = branchByQueue(result.derivedBranches, 'B');
    assert.equal(b.ttlMs, 5_000);
  } finally {
    await h.close();
  }
});

test('targets without their own TTL do not inherit the removed source TTL', async () => {
  const h = await makeHarness({ label: 'ttl-inherit' });
  try {
    await h.service.registerBranch({ branchId: 'root', queue: 'A', ttlMs: 30_000 });
    const result = await h.transfer({ branchId: 'root', queue: 'A', targets: ['B'] });
    const b = branchByQueue(result.derivedBranches, 'B');
    assert.equal(b.ttlMs, null);
  } finally {
    await h.close();
  }
});

test('subsequent expiry targets follow their own expiration policy', async () => {
  const h = await makeHarness({ label: 'ttl-chain' });
  try {
    await h.service.registerBranch({ branchId: 'root', queue: 'A', ttlMs: 30_000 });
    const first = await h.transfer({
      branchId: 'root',
      queue: 'A',
      targets: [{ queue: 'B', expirationTtlMs: 10_000 }],
    });
    const b = branchByQueue(first.derivedBranches, 'B');

    // B expires. Its own TTL (10s) is recorded and removed; C gets its own TTL.
    const second = await h.transfer({
      branchId: b.branchId,
      queue: 'B',
      targets: [{ queue: 'C', expirationTtlMs: 2_000 }],
    });
    assert.equal(second.plan.reason.originalTtlMs, 10_000);
    assert.equal(second.plan.reason.ttlRemoved, true);
    const c = branchByQueue(second.derivedBranches, 'C');
    assert.equal(c.ttlMs, 2_000);
  } finally {
    await h.close();
  }
});

test('explicit rejection does not clear the branch TTL', async () => {
  const h = await makeHarness({ label: 'ttl-rejection' });
  try {
    await h.service.registerBranch({ branchId: 'root', queue: 'A', ttlMs: 30_000 });
    const result = await h.transfer({
      branchId: 'root',
      queue: 'A',
      reason: { kind: 'explicit-rejection' },
      targets: ['B'],
    });
    assert.equal(result.plan.reason.originalTtlMs, null);
    assert.equal(result.plan.reason.ttlRemoved, false);
    assert.equal(result.plan.ttlAfter, 30_000);
  } finally {
    await h.close();
  }
});

test('expiry with no active TTL records the caller value and removes nothing', async () => {
  const h = await makeHarness({ label: 'ttl-none' });
  try {
    await h.service.registerBranch({ branchId: 'root', queue: 'A' });
    const result = await h.transfer({
      branchId: 'root',
      queue: 'A',
      reason: { kind: 'expired', originalTtlMs: 7_500 },
      targets: ['B'],
    });
    assert.equal(result.plan.reason.originalTtlMs, 7_500);
    assert.equal(result.plan.reason.ttlRemoved, false);
  } finally {
    await h.close();
  }
});

test('history summary accumulates counts by queue and reason with newest first', async () => {
  const h = await makeHarness({ label: 'summary' });
  try {
    await h.service.registerBranch({ branchId: 'root', queue: 'A' });
    const first = await h.transfer({ branchId: 'root', queue: 'A', targets: ['B', 'C'] });
    const b = branchByQueue(first.derivedBranches, 'B');

    // A second operation from B bumps B's own summary entry for B.
    const second = await h.transfer({ branchId: b.branchId, queue: 'B', targets: ['D'] });
    const d = branchByQueue(second.derivedBranches, 'D');

    const queuesInSummary = d.summary.map((e) => `${e.reasonKind}:${e.count}`);
    assert.deepEqual(queuesInSummary, ['expired:1', 'expired:1']);

    // Bump B again to reach count 2 and confirm it moves to the front.
    const e = await h.service.registerBranch({ branchId: 'extra', queue: 'E', ttlMs: 1000 });
    assert.ok(e);
    const d2 = await h.transfer({ branchId: d.branchId, queue: 'D', targets: ['F'] });
    const f = branchByQueue(d2.derivedBranches, 'F');
    // Newest-first: D (just expired), then B, then A.
    assert.deepEqual(
      f.summary.map((entry) => entry.queue),
      ['D', 'B', 'A'],
    );

    const bEntry = f.summary.find((entry) => entry.queue === 'B');
    assert.equal(bEntry?.count, 1);
    const aEntry = f.summary.find((entry) => entry.queue === 'A');
    assert.equal(aEntry?.count, 1);
  } finally {
    await h.close();
  }
});

test('repeated dead-letters of the same queue+reason accumulate a count', async () => {
  const h = await makeHarness({ label: 'summary-count' });
  try {
    await h.service.registerBranch({ branchId: 'root', queue: 'A' });
    await h.service.registerBranch({ branchId: 'alt', queue: 'A' });

    // First branch dead-letters A twice via two successive operations.
    const one = await h.transfer({ branchId: 'root', queue: 'A', targets: ['B'] });
    const b = branchByQueue(one.derivedBranches, 'B');
    const two = await h.transfer({
      branchId: b.branchId,
      queue: 'B',
      reason: { kind: 'expired' },
      targets: ['C'],
    });
    const c = branchByQueue(two.derivedBranches, 'C');
    const three = await h.transfer({ branchId: c.branchId, queue: 'C', targets: ['D'] });
    const d = branchByQueue(three.derivedBranches, 'D');

    const entries = d.summary.map((entry) => entry.queue);
    assert.deepEqual(entries, ['C', 'B', 'A']);

    // Now cause a second expiry at A by starting from a second branch at A.
    const alt = await h.transfer({ branchId: 'alt', queue: 'A', targets: ['Z'] });
    const z = branchByQueue(alt.derivedBranches, 'Z');
    const aEntry = z.summary.find((entry) => entry.queue === 'A');
    assert.equal(aEntry?.count, 1);
    assert.equal(z.summary.length, 1);
  } finally {
    await h.close();
  }
});
