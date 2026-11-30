import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ManualClock } from '../src/clock.ts';
import { Coordinator } from '../src/coordinator.ts';
import { SimulatedClient } from '../src/client.ts';
import { QuotaNode } from '../src/node.ts';
import { SimulatedNetwork, mulberry32 } from '../src/network.ts';
import { checkBudget, type BudgetReport } from '../src/sim.ts';

const WINDOW = 1000;
const SKEW = 10;

/**
 * Seeded schedule mixing borrows, partial returns, full returns, admits,
 * reboots, and partitions over a lossy/duplicating network.  After the run:
 * every window is inside budget, every lease is accounted exactly once
 * (consumed + returned + outstanding <= granted, outstanding >= 0), and each
 * accepted return id releases quota exactly once.
 */
async function partialFuzz(seed: number): Promise<void> {
  const random = mulberry32(seed);
  const GLOBAL = 80;
  const TENANTS = { A: 40, B: 35 } as const;
  const trueClock = new ManualClock(0);
  const coordinator = new Coordinator({
    clock: trueClock,
    windowMs: WINDOW,
    skewMs: SKEW,
    globalLimitPerWindow: GLOBAL,
    tenantLimitsPerWindow: TENANTS,
    leaseTtlMs: 300,
  });
  const network = new SimulatedNetwork({
    coordinator,
    trueClock,
    policy: {
      latencyMs: () => 1 + Math.floor(random() * 25),
      copies: () => (random() < 0.3 ? 2 : 1),
      drop: () => random() < 0.08,
    },
  });

  const nodes = ['n0', 'n1', 'n2'].map((nodeId) => {
    const node = new QuotaNode({
      nodeId,
      clock: network.clockFor(nodeId, Math.floor(random() * (2 * SKEW + 1)) - SKEW),
      skewMs: SKEW,
      borrowAmount: 20,
      tenantId: nodeId === 'n2' ? 'B' : 'A',
    });
    const client = new SimulatedClient(network, node);
    network.registerNode(client);
    return { node, client };
  });

  const drain = () => new Promise<void>((r) => setImmediate(r));
  const track = <X>(p: Promise<X>): { done: boolean; value?: X } => {
    const s: { done: boolean; value?: X } = { done: false };
    p.then((v) => {
      s.done = true;
      s.value = v;
    });
    return s;
  };
  const settle = async (s: { done: boolean }, budget: number): Promise<void> => {
    const deadline = network.now + budget;
    await drain();
    while (!s.done && network.now < deadline) {
      network.advanceBy(1);
      await drain();
    }
  };

  let rid = 0;
  for (let round = 0; round < 180; round += 1) {
    for (const { node } of nodes) {
      if (random() < 0.1) {
        if (network.isOffline(node.nodeId)) network.heal(node.nodeId);
        else network.partition(node.nodeId);
      }
    }
    const target = nodes[Math.floor(random() * nodes.length)]!;
    const roll = random();
    if (roll < 0.28) {
      rid += 1;
      const s = track(target.node.borrow(target.client, `b-${rid}`, 10 + Math.floor(random() * 11)));
      await settle(s, 40);
    } else if (roll < 0.55) {
      target.node.tryAdmit(1 + Math.floor(random() * 4));
    } else if (roll < 0.82) {
      // Partial or full return of whatever is still spendable.
      const remaining = target.node.localRemaining();
      if (remaining > 0) {
        const partial = random() < 0.7;
        const amount = partial ? 1 + Math.floor(random() * remaining) : remaining;
        const id = `ret-${target.node.nodeId}-${round}`;
        const intent = target.node.prepareReturn(id, { amount });
        if (intent) {
          const s = track(target.node.submitReturn(target.client, intent));
          await settle(s, 50);
        }
      }
    } else if (roll < 0.94) {
      target.node.tryAdmit(1 + Math.floor(random() * 4));
    } else {
      target.node.reboot();
      const s = track(target.node.replayReturns(target.client));
      await settle(s, 50);
    }
    if (random() < 0.3) network.advanceBy(10 + Math.floor(random() * 50));
    await drain();
  }

  // Drain everything in flight.
  for (let i = 0; i < 50; i += 1) {
    network.advanceBy(15);
    await drain();
  }

  // Each accepted return id credited exactly once, with a positive amount.
  const creditsByReturnId = new Map<string, number>();
  for (const record of coordinator.recordsOfKind('return_accepted')) {
    assert.ok(record.credited > 0, `seed ${seed}: non-positive credit`);
    creditsByReturnId.set(record.returnId, (creditsByReturnId.get(record.returnId) ?? 0) + 1);
  }
  for (const [returnId, count] of creditsByReturnId) {
    assert.equal(count, 1, `seed ${seed}: return ${returnId} credited ${count} times`);
  }

  // Every lease accounts for no more than its amount, with non-negative residue.
  for (const leaseId of coordinator.leaseIds()) {
    const summary = coordinator.leaseSummary(leaseId)!;
    assert.ok(
      summary.reportedConsumed + summary.creditedReturns <= summary.amount,
      `seed ${seed}: lease ${leaseId} over-accounted`,
    );
    assert.ok(summary.outstanding >= 0, `seed ${seed}: lease ${leaseId} negative outstanding`);
    assert.ok(summary.outstanding <= summary.amount, `seed ${seed}: lease ${leaseId} outstanding > amount`);
  }

  // Real admissions never exceed budget.
  const admissions = nodes.flatMap(({ node }) =>
    node.allAdmissions().map((record) => ({ ...record, nodeId: node.nodeId })),
  );
  const byWindow = new Map<number, { total: number; tenants: Record<string, number> }>();
  for (const record of admissions) {
    const bucket = byWindow.get(record.windowIndex) ?? { total: 0, tenants: {} };
    byWindow.set(record.windowIndex, bucket);
    bucket.total += record.cost;
    bucket.tenants[record.tenantId] = (bucket.tenants[record.tenantId] ?? 0) + record.cost;
  }
  const budget: BudgetReport = {
    admissions,
    windows: [...byWindow.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([windowIndex, b]) => ({ windowIndex, total: b.total, tenants: b.tenants, entries: 0 })),
  };
  assert.deepEqual(
    checkBudget(budget, { globalLimitPerWindow: GLOBAL, tenantLimitsPerWindow: TENANTS }),
    [],
    `seed ${seed}: budget violation`,
  );

  // Committed quota never exceeds its window/tenant limit and never goes
  // negative, so partial credits release exactly what was reserved.
  for (const w of coordinator.knownWindows()) {
    const snap = coordinator.windowSnapshot(w);
    assert.ok(snap.globalReserved <= GLOBAL, `seed ${seed}: w${w} committed ${snap.globalReserved}`);
    assert.ok(snap.globalReserved >= 0, `seed ${seed}: w${w} negative committed`);
    assert.ok(snap.globalConsumed <= snap.globalReserved, `seed ${seed}: w${w} consumed > committed`);
    assert.ok(snap.globalAvailable >= 0, `seed ${seed}: w${w} negative availability`);
    for (const [tenant, reserved] of Object.entries(snap.tenantReserved)) {
      assert.ok(reserved <= TENANTS[tenant as keyof typeof TENANTS], `seed ${seed}: w${w} t${tenant} ${reserved}`);
      assert.ok(reserved >= 0, `seed ${seed}: w${w} t${tenant} negative`);
    }
  }
}

test('fuzz: partial returns under lossy delivery never overspend or double-credit', async () => {
  for (const seed of [3, 11, 29, 47]) {
    await partialFuzz(seed);
  }
});
