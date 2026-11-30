import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ManualClock } from '../src/clock.ts';
import { Coordinator } from '../src/coordinator.ts';
import { DirectClient, SimulatedClient } from '../src/client.ts';
import { QuotaNode } from '../src/node.ts';
import { SimulatedNetwork, type DeliveryPolicy } from '../src/network.ts';
import type { ReturnConfirm, WireMessage } from '../src/protocol.ts';

const WINDOW = 1000;
const SKEW = 10;

// ---------------------------------------------------------------- direct rig

function directHarness(): {
  coordinator: Coordinator;
  client: DirectClient;
  clock: ManualClock;
  node(nodeId: string, tenantId: string, amount?: number): QuotaNode;
} {
  const clock = new ManualClock(100);
  const coordinator = new Coordinator({
    clock,
    windowMs: WINDOW,
    skewMs: SKEW,
    globalLimitPerWindow: 100,
    tenantLimitsPerWindow: { A: 60, B: 60 },
    leaseTtlMs: 400,
  });
  const client = new DirectClient(coordinator);
  return {
    coordinator,
    client,
    clock,
    node(nodeId, tenantId, amount = 40) {
      return new QuotaNode({
        nodeId,
        clock,
        skewMs: SKEW,
        borrowAmount: amount,
        tenantId,
      });
    },
  };
}

test('a node granted 10 and having spent 3 can return 4 and keep spending 3', async () => {
  const h = directHarness();
  const node = h.node('n1', 'A');
  assert.equal((await node.borrow(h.client, 'r1', 10)).ok, true);
  assert.equal(h.coordinator.available('A').tenant, 50);

  assert.equal(node.tryAdmit(3).ok, true);
  assert.equal(node.localRemaining(), 7);

  const intent = node.preparePartialReturn('ret1', 4);
  assert.ok(intent);
  assert.equal(intent.amount, 4);
  assert.equal(intent.consumedAtBoundary, 3);
  // The untouched slice stays spendable; the offered slice does not.
  assert.equal(node.isFrozen(), false);
  assert.equal(node.localRemaining(), 3);
  assert.equal(node.tryAdmit(4).ok, false, 'offered slice must be inadmissible');
  assert.equal(node.tryAdmit(4).reason, 'insufficient_local_lease');

  // Confirm: exactly the offered amount is credited back.
  const confirm = await node.submitReturn(h.client, intent);
  assert.equal(confirm.accepted, true);
  assert.equal(confirm.credited, 4);
  assert.equal(h.coordinator.available('A').tenant, 54);
  assert.equal(h.coordinator.available('A').global, 94);

  // The node keeps using the other 3 units.
  assert.equal(node.tryAdmit(3).ok, true);
  assert.equal(node.localRemaining(), 0);
  assert.equal(node.tryAdmit(1).ok, false);

  // Node-side bookkeeping still accounts for the whole lease exactly once.
  assert.equal(node.consumedInWindow(0), 6);
  assert.equal(node.leaseAccounting()?.offered, 4);
  const summary = h.coordinator.leaseSummary(intent.leaseId)!;
  assert.equal(summary.amount, 10);
  assert.equal(summary.creditedReturns, 4);
});

test('the legacy no-amount call still returns the whole remainder and closes the lease', async () => {
  const h = directHarness();
  const node = h.node('n1', 'A');
  await node.borrow(h.client, 'r1', 10);
  node.tryAdmit(4);
  const intent = node.prepareReturn('ret1');
  assert.ok(intent);
  assert.equal(intent.amount, 6);
  assert.equal(intent.consumedAtBoundary, 4);
  assert.equal(node.isFrozen(), true);
  assert.equal(node.localRemaining(), 0);
  assert.equal(node.tryAdmit(1).reason, 'return_frozen');
  const confirm = await node.submitReturn(h.client, intent);
  assert.equal(confirm.accepted, true);
  assert.equal(confirm.credited, 6);
  // 60 - 10 + 6 = 56: the 4 consumed units stay committed.
  assert.equal(h.coordinator.available('A').tenant, 56);
});

test('two partial returns plus consumption still sum to the lease amount', async () => {
  const h = directHarness();
  const node = h.node('n1', 'A');
  await node.borrow(h.client, 'r1', 12);
  node.tryAdmit(3); // 3 consumed

  const first = node.preparePartialReturn('ret-a', 4)!;
  assert.equal(first.consumedAtBoundary, 3);
  node.tryAdmit(2); // 5 consumed total

  const second = node.preparePartialReturn('ret-b', 3)!;
  assert.equal(second.consumedAtBoundary, 5);
  // 12 - consumed(5) - offered(7) = 0 spendable.
  assert.equal(node.localRemaining(), 0);

  const ca = await node.submitReturn(h.client, first);
  const cb = await node.submitReturn(h.client, second);
  assert.equal(ca.accepted, true);
  assert.equal(ca.credited, 4);
  assert.equal(cb.accepted, true);
  assert.equal(cb.credited, 3);
  assert.equal(h.coordinator.available('A').tenant, 60 - 12 + 7);

  const summary = h.coordinator.leaseSummary(first.leaseId)!;
  assert.equal(summary.creditedReturns, 7);
});

test('partial return rejects zero, negative, fractional, and over-balance amounts', async () => {
  const h = directHarness();
  const node = h.node('n1', 'A');
  await node.borrow(h.client, 'r1', 10);
  for (const amount of [0, -1, 2.5, Number.NaN, 11]) {
    assert.equal(node.preparePartialReturn(`bad-${String(amount)}`, amount), null, `amount ${String(amount)}`);
  }
  assert.equal(node.localRemaining(), 10);
});

test('prepareReturn with no amount keeps the original behavior', async () => {
  const h = directHarness();
  const node = h.node('n1', 'A');
  await node.borrow(h.client, 'r1', 10);
  node.tryAdmit(3);
  const full = node.prepareReturn('ret1');
  assert.ok(full);
  assert.equal(full.amount, 7);
  assert.equal(full.consumedAtBoundary, 3);
  assert.equal(node.isFrozen(), true);
  assert.equal(node.canAdmit(), false);
  assert.equal(node.tryAdmit(1).ok, false);
  const confirm = await node.submitReturn(h.client, full);
  assert.equal(confirm.accepted, true);
  assert.equal(confirm.credited, 7);
});

test('a partial return keeps the original lease generation in the intent', async () => {
  const h = directHarness();
  const node = h.node('n1', 'A');
  await node.borrow(h.client, 'r1', 10);
  const intent = node.preparePartialReturn('ret1', 4)!;
  assert.equal(intent.generation, node.generation);
  assert.equal(intent.generation, 1);
});

test('returnAmount prepares and sends in one call', async () => {
  const h = directHarness();
  const node = h.node('n1', 'A');
  await node.borrow(h.client, 'r1', 10);
  node.tryAdmit(3);
  const confirm = await node.returnAmount(h.client, 'ret1', 4);
  assert.ok(confirm);
  assert.equal(confirm.accepted, true);
  assert.equal(confirm.credited, 4);
  assert.equal(node.localRemaining(), 3);
  assert.equal(node.canAdmit(), true);
});

test('archivedLeases lists retired generations oldest-first', async () => {
  const h = directHarness();
  const node = h.node('n1', 'A');
  await node.borrow(h.client, 'r1', 10);
  node.tryAdmit(3);
  node.preparePartialReturn('ret1', 4);
  node.reboot();
  await node.borrow(h.client, 'r2', 10);
  node.tryAdmit(2);
  node.reboot();
  const archived = node.archivedLeases();
  assert.equal(archived.length, 2);
  assert.deepEqual(
    archived.map((a) => a.generation),
    [1, 2],
  );
  assert.equal(archived[0]!.offered, 4);
  assert.equal(archived[0]!.consumed, 3);
  assert.equal(archived[1]!.offered, 0);
  assert.equal(archived[1]!.consumed, 2);
});

test('preparing the same return id twice does not freeze a second slice', async () => {
  const h = directHarness();
  const node = h.node('n1', 'A');
  await node.borrow(h.client, 'r1', 10);
  node.tryAdmit(3);
  const first = node.preparePartialReturn('ret1', 4)!;
  const again = node.prepareReturn('ret1', { amount: 4 });
  assert.ok(again);
  assert.deepEqual(again, first);
  // Only the first call froze units: 10 - 3 consumed - 4 offered = 3 spendable.
  assert.equal(node.localRemaining(), 3);
  assert.equal(node.leaseAccounting()?.offered, 4);
});

// ----------------------------------------------------- simulated interleaving

function rig(policy: DeliveryPolicy, start = 100): {
  network: SimulatedNetwork;
  coordinator: Coordinator;
  addNode(nodeId: string, tenantId: string, amount?: number): {
    node: QuotaNode;
    client: SimulatedClient;
  };
} {
  const trueClock = new ManualClock(start);
  const coordinator = new Coordinator({
    clock: trueClock,
    windowMs: WINDOW,
    skewMs: SKEW,
    globalLimitPerWindow: 100,
    tenantLimitsPerWindow: { A: 60, B: 60 },
    leaseTtlMs: 400,
  });
  const network = new SimulatedNetwork({ coordinator, policy, trueClock });
  return {
    network,
    coordinator,
    addNode(nodeId, tenantId, amount = 40) {
      const node = new QuotaNode({
        nodeId,
        clock: network.clockFor(nodeId, 0),
        skewMs: SKEW,
        borrowAmount: amount,
        tenantId,
      });
      const client = new SimulatedClient(network, node);
      network.registerNode(client);
      return { node, client };
    },
  };
}

async function settle<T>(
  network: SimulatedNetwork,
  tracked: { done: boolean; value?: T },
  budgetMs = 500,
): Promise<T | undefined> {
  const deadline = network.now + budgetMs;
  await new Promise((resolve) => setImmediate(resolve));
  while (!tracked.done && network.now < deadline) {
    network.advanceBy(1);
    await new Promise((resolve) => setImmediate(resolve));
  }
  return tracked.value;
}

function track<T>(promise: Promise<T>): { done: boolean; value?: T } {
  const state: { done: boolean; value?: T } = { done: false };
  promise.then((value) => {
    state.done = true;
    state.value = value;
  });
  return state;
}

/**
 * Delayed, duplicated return delivery with a node restart before the
 * confirmation arrives.  The coordinator must credit exactly the offered 4
 * units, once, and the remaining reservation must still reconcile with the
 * node's own ledger.
 */
test('delayed duplicated partial return survives a reboot and credits exactly 4', async () => {
  let returnCopy = 0;
  const policy: DeliveryPolicy = {
    latencyMs(message: WireMessage): number {
      if (message.type === 'return.intent') {
        returnCopy += 1;
        // Two copies of the same intent, deliberately out of order.
        return returnCopy === 1 ? 40 : 12;
      }
      return 10;
    },
    copies: (message: WireMessage) => (message.type === 'return.intent' ? 2 : 1),
  };
  const r = rig(policy);
  const { node, client } = r.addNode('n1', 'A');

  // Borrow 10, spend 3.
  const borrow = track(node.borrow(client, 'r1', 10));
  const borrowOut = await settle(r.network, borrow);
  assert.equal(borrowOut?.ok, true);
  assert.equal(r.coordinator.available('A').tenant, 50);

  assert.equal(node.tryAdmit(3).ok, true);
  const nodeAccountingBeforeReboot = node.leaseAccounting();
  assert.deepEqual(nodeAccountingBeforeReboot, { granted: 10, consumed: 3, offered: 0, spendable: 7 });

  // Offer 4 and keep 3 locally spendable, then reboot *before* any confirmation.
  const intent = node.preparePartialReturn('ret1', 4)!;
  assert.equal(intent.amount, 4);
  assert.equal(intent.consumedAtBoundary, 3);
  assert.equal(intent.generation, 1);
  assert.deepEqual(node.durableReturnIntents().map((i) => i.returnId), ['ret1']);

  node.reboot();
  assert.equal(node.generation, 2);
  // The generation-1 ledger (the 3 spent units) is retained for late reporting.
  assert.equal(node.admissionsOf(1).length, 1);
  assert.equal(node.admissionsOf(1)[0]!.cost, 3);

  // Replay the durable intent; it still names the original lease generation.
  const replay = track(node.replayReturns(client));
  await settle(r.network, replay, 300);

  // Coordinator available quota rose by exactly 4 — once, despite two copies.
  assert.equal(r.coordinator.available('A').tenant, 54);
  assert.equal(r.coordinator.available('A').global, 94);
  const accepted = r.coordinator.recordsOfKind('return_accepted').filter((x) => x.returnId === 'ret1');
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0]!.credited, 4);
  assert.equal(accepted[0]!.leaseGeneration, 1);

  // The duplicated intent must not be re-credited under a fresh decision.
  assert.equal(r.coordinator.records().filter((x) => x.kind === 'return_rejected').length, 0);

  // Report generation-1 consumption late; it must still reconcile the lease.
  const report = track(node.reportGeneration(client, 1, 'g1-report'));
  await settle(r.network, report, 200);

  const summary = r.coordinator.leaseSummary(intent.leaseId)!;
  assert.equal(summary.reportedConsumed, 3);
  assert.equal(summary.creditedReturns, 4);
  // 3 consumed + 4 returned + 3 lost-on-reboot-but-still-reserved = 10.
  assert.equal(summary.outstanding, 3);
  assert.equal(summary.reportedConsumed + summary.creditedReturns + summary.outstanding, summary.amount);

  // The node's own archived accounting still matches what it did.
  const archived = node.accountingOf(intent.leaseId);
  assert.ok(archived);
  assert.equal(archived.generation, 1);
  assert.equal(archived.amount, 10);
  assert.equal(archived.consumed, 3);
  assert.equal(archived.offered, 4);
  assert.equal(archived.spendable, 3);
});

test('a duplicated confirmation delivery is applied to the node only once', async () => {
  // Duplicate coordinator->node replies as well as the intent.
  const r = rig(
    { latencyMs: () => 10, copies: (m: WireMessage) => (m.type === 'return.intent' || m.type === 'return.confirm' ? 2 : 1) },
    100,
  );
  const { node, client } = r.addNode('n1', 'A');
  const borrow = track(node.borrow(client, 'r1', 10));
  await settle(r.network, borrow);
  node.tryAdmit(3);
  const intent = node.preparePartialReturn('ret1', 4)!;
  const returned = track(node.submitReturn(client, intent));
  const confirm = (await settle(r.network, returned, 200)) as ReturnConfirm;
  assert.equal(confirm.accepted, true);
  assert.equal(confirm.credited, 4);
  assert.equal(r.coordinator.available('A').tenant, 54);

  // Let the duplicate confirm copy land.
  await settle(r.network, { done: false }, 100);
  assert.equal(r.coordinator.available('A').tenant, 54);
  assert.equal(
    r.coordinator.recordsOfKind('return_accepted').filter((x) => x.returnId === 'ret1').length,
    1,
  );
});

test('a confirmation that lands after a reboot is still matched to the durable intent', async () => {
  // Slow return so the confirmation arrives well after the synchronous reboot.
  const r = rig({ latencyMs: (m: WireMessage) => (m.type === 'return.intent' ? 120 : 10) }, 100);
  const { node, client } = r.addNode('n1', 'A');
  const borrow = track(node.borrow(client, 'r1', 10));
  await settle(r.network, borrow);
  node.tryAdmit(3);
  const intent = node.preparePartialReturn('ret1', 4)!;

  const returned = track(node.submitReturn(client, intent));
  // Reboot while the intent and its reply are still in flight.
  node.reboot();
  assert.equal(node.generation, 2);
  assert.equal(node.durableReturnIntents().map((i) => i.returnId).join(','), 'ret1');

  const confirm = (await settle(r.network, returned, 400)) as ReturnConfirm;
  assert.equal(confirm.accepted, true);
  assert.equal(confirm.credited, 4);
  assert.equal(r.coordinator.available('A').tenant, 54);
  // The node has recorded the confirmation even though it rebooted.
  assert.deepEqual(node.durableReturnIntents(), []);
  const archived = node.accountingOf(intent.leaseId)!;
  assert.equal(archived.confirmedCredit, 4);
  assert.equal(archived.offered, 4);
  assert.equal(archived.spendable, 3);
});

test('a partial return cannot re-offer already-credited units under a new id', async () => {
  const h = directHarness();
  const node = h.node('n1', 'A');
  await node.borrow(h.client, 'r1', 10);
  node.tryAdmit(3);
  const first = node.preparePartialReturn('ret1', 4)!;
  assert.equal((await node.submitReturn(h.client, first)).accepted, true);
  assert.equal(h.coordinator.available('A').tenant, 54);

  // Claim the same 4 again under a fresh id: consumption 3 + amount 4 + the 4
  // already credited is 11 > 10, so the lease would be over-accounted.
  const forged = { ...first, returnId: 'ret1-again' };
  const confirm = await node.submitReturn(h.client, forged);
  assert.equal(confirm.accepted, false);
  assert.equal(confirm.credited, 0);
  assert.equal(h.coordinator.available('A').tenant, 54);
});

test('mixed partial returns, admits, and a late report reconcile on both sides', async () => {
  const h = directHarness();
  const node = h.node('n1', 'A');
  await node.borrow(h.client, 'r1', 12);
  node.tryAdmit(3); // consumed 3 (seq 1)
  const retA = node.preparePartialReturn('ret-a', 4)!; // boundary 1, consumed 3
  node.tryAdmit(2); // consumed 5 (seq 2)
  assert.equal(node.localRemaining(), 3);
  const retB = node.preparePartialReturn('ret-b', 3)!; // whole remaining, closes lease
  assert.equal(retB.consumedAtBoundary, 5);
  assert.equal(node.isFrozen(), true);

  assert.equal((await node.submitReturn(h.client, retA)).credited, 4);
  // Report the first two admissions *after* ret-a is credited.  The boundary
  // of ret-b (5) covers both seqs while ret-a's boundary (1) covers only seq 1,
  // so neither is refused as contradicting a boundary.
  node.tryAdmit(1, { at: 200 }); // refused: lease frozen
  await node.reportConsumption(h.client, 'rep1');
  assert.equal((await node.submitReturn(h.client, retB)).credited, 3);

  const summary = h.coordinator.leaseSummary(retA.leaseId)!;
  assert.equal(summary.amount, 12);
  assert.equal(summary.reportedConsumed, 5);
  assert.equal(summary.creditedReturns, 7);
  assert.equal(summary.outstanding, 0);
  assert.equal(summary.reportedConsumed + summary.creditedReturns, summary.amount);

  const nodeAccounting = node.leaseAccounting()!;
  assert.equal(nodeAccounting.consumed, 5);
  assert.equal(nodeAccounting.offered, 7);
  assert.equal(nodeAccounting.spendable, 0);
  assert.equal(h.coordinator.available('A').tenant, 60 - 12 + 7);
});

test('a forged partial return under-declaring consumption is refused', async () => {
  const h = directHarness();
  const node = h.node('n1', 'A');
  await node.borrow(h.client, 'r1', 10);
  node.tryAdmit(3);
  const intent = node.preparePartialReturn('ret1', 4)!; // honest boundary: consumed 3
  assert.equal(intent.consumedAtBoundary, 3);
  assert.equal((await node.submitReturn(h.client, intent)).credited, 4);
  assert.equal(h.coordinator.available('A').tenant, 54);

  // Now forge a second intent claiming only 1 consumed while asking for the
  // remaining 6: consumedAtBoundary(1) + amount(6) + creditedReturns(4) = 11
  // > 10, so it would re-open units already acknowledged as spent and is
  // refused.
  const forged: typeof intent = {
    ...intent,
    returnId: 'ret-forged',
    frozenFromSeq: 1,
    consumedAtBoundary: 1,
    amount: 6,
  };
  const confirm = await node.submitReturn(h.client, forged);
  assert.equal(confirm.accepted, false);
  assert.equal(confirm.reason, 'exceeds_lease');
  assert.equal(h.coordinator.available('A').tenant, 54);
});

test('out-of-order delivery of two partial returns is both credited correctly', async () => {
  let returnCopy = 0;
  const r = rig({
    latencyMs(message: WireMessage): number {
      if (message.type === 'return.intent') {
        returnCopy += 1;
        // ret-a (smaller boundary) is delivered first, ret-b second — but the
        // second copy is delayed so the larger boundary arrives first.
        const isRetA = message.returnId === 'ret-a';
        if (isRetA) return returnCopy === 1 ? 60 : 60;
        return 10;
      }
      return 10;
    },
  }, 100);
  const { node, client } = r.addNode('n1', 'A');
  const borrow = track(node.borrow(client, 'r1', 12));
  await settle(r.network, borrow);

  node.tryAdmit(3); // seq 1, consumed 3
  const retA = node.preparePartialReturn('ret-a', 4)!; // boundary 1
  node.tryAdmit(2); // seq 2, consumed 5
  const retB = node.preparePartialReturn('ret-b', 3)!; // boundary 2, closes lease
  assert.equal(retA.consumedAtBoundary, 3);
  assert.equal(retB.consumedAtBoundary, 5);

  const sentA = track(node.submitReturn(client, retA));
  // Let ret-b be sent and delivered first.
  const sentB = track(node.submitReturn(client, retB));
  const confirmB = (await settle(r.network, sentB, 100)) as ReturnConfirm;
  assert.equal(confirmB.accepted, true, 'larger-boundary return must be accepted');
  assert.equal(confirmB.credited, 3);

  // ret-a (smaller boundary) arrives later: still valid, still credited once.
  const confirmA = (await settle(r.network, sentA, 100)) as ReturnConfirm;
  assert.equal(confirmA.accepted, true, 'smaller-boundary return must not be refused');
  assert.equal(confirmA.credited, 4);

  assert.equal(r.coordinator.available('A').tenant, 60 - 12 + 7);
  assert.equal(r.coordinator.leaseSummary(retA.leaseId)!.creditedReturns, 7);
});
