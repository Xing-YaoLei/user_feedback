/**
 * Human-readable walkthrough of partial quota returns.
 *
 *   node demo/partial-return.ts
 *
 * Phase 1 — the core requirement on a direct, in-process link:
 *   borrow 10, spend 3, return 4, and keep admitting from the other 3.
 *
 * Phase 2 — the same intent over a simulated network whose return delivery is
 * delayed and duplicated, with a node restart before the confirmation lands:
 *   the coordinator still credits exactly 4 units, once, and the node's own
 *   record of the abandoned generation still reconciles.
 *
 * Prints the schedule, the coordinator's return decisions, and both sides' accounting,
 * to be read alongside test/partial-return.test.ts.
 */

import { ManualClock } from '../src/clock.ts';
import { Coordinator } from '../src/coordinator.ts';
import { DirectClient, SimulatedClient } from '../src/client.ts';
import { QuotaNode } from '../src/node.ts';
import { SimulatedNetwork, type DeliveryPolicy } from '../src/network.ts';
import type { ReturnConfirm, WireMessage } from '../src/protocol.ts';

const WINDOW = 1000;
const SKEW = 10;
const TENANT_LIMIT = 60;

const line = (): void => console.log('─'.repeat(78));

// ---------------------------------------------------------------- phase 1

const clock1 = new ManualClock(100);
const coordinator1 = new Coordinator({
  clock: clock1,
  windowMs: WINDOW,
  skewMs: SKEW,
  globalLimitPerWindow: 100,
  tenantLimitsPerWindow: { A: TENANT_LIMIT },
  leaseTtlMs: 400,
});
const client1 = new DirectClient(coordinator1);
const node1 = new QuotaNode({ nodeId: 'alpha', clock: clock1, skewMs: SKEW, borrowAmount: 10, tenantId: 'A' });

interface Step {
  phase: string;
  at: number;
  action: string;
  detail: string;
}
const steps: Step[] = [];
const step = (phase: string, at: number, action: string, detail: string): void => {
  steps.push({ phase, at, action, detail });
};

step('1', clock1.now(), 'alpha.borrow(10)', 'tenant A, generation 1');
if (!(await node1.borrow(client1, 'req-1', 10)).ok) throw new Error('phase 1 borrow failed');

step('1', clock1.now(), 'alpha.admit(3)', 'local admission; 7 of the lease left');
if (!node1.tryAdmit(3).ok) throw new Error('phase 1 admission failed');

step('1', clock1.now(), 'alpha.prepareReturn({ amount: 4 })', 'freeze 4; the other 3 stay spendable');
const intent1 = node1.prepareReturn('ret-1', { amount: 4 });
if (!intent1) throw new Error('phase 1 expected a partial return intent');

step('1', clock1.now(), 'alpha.submitReturn(ret-1)', 'coordinator credits exactly the offered 4');
const confirm1 = await node1.submitReturn(client1, intent1);

step('1', clock1.now(), 'alpha.admit(3)', 'the untouched 3 units are still admissible');
if (!node1.tryAdmit(3).ok) throw new Error('phase 1 could not spend the kept 3');

step('1', clock1.now(), 'alpha.reportConsumption', 'report the 6 units actually admitted');
await node1.reportConsumption(client1, 'rep-1');

const summary1 = coordinator1.leaseSummary(intent1.leaseId)!;
const available1 = coordinator1.available('A');

// ---------------------------------------------------------------- phase 2

const trueClock2 = new ManualClock(100);
const coordinator2 = new Coordinator({
  clock: trueClock2,
  windowMs: WINDOW,
  skewMs: SKEW,
  globalLimitPerWindow: 100,
  tenantLimitsPerWindow: { A: TENANT_LIMIT },
  leaseTtlMs: 400,
});

let returnCopy = 0;
const policy: DeliveryPolicy = {
  latencyMs(message: WireMessage): number {
    if (message.type === 'return.intent') {
      returnCopy += 1;
      // Two copies of the same intent, arriving out of order.
      return returnCopy === 1 ? 80 : 20;
    }
    return 10;
  },
  copies: (message: WireMessage) => (message.type === 'return.intent' ? 2 : 1),
};

const network2 = new SimulatedNetwork({ coordinator: coordinator2, policy, trueClock: trueClock2 });
const node2 = new QuotaNode({
  nodeId: 'alpha',
  clock: network2.clockFor('alpha', 0),
  skewMs: SKEW,
  borrowAmount: 10,
  tenantId: 'A',
});
const client2 = new SimulatedClient(network2, node2);
network2.registerNode(client2);

async function settle<T>(promise: Promise<T>, budgetMs = 400): Promise<T> {
  let value!: T;
  let done = false;
  promise.then((v) => {
    value = v;
    done = true;
  });
  const deadline = trueClock2.now() + budgetMs;
  await new Promise((resolve) => setImmediate(resolve));
  while (!done && trueClock2.now() < deadline) {
    network2.advanceBy(1);
    await new Promise((resolve) => setImmediate(resolve));
  }
  if (!done) throw new Error('reply did not arrive in time');
  return value;
}

const at2 = (): number => trueClock2.now();

step('2', at2(), 'alpha.borrow(10)', 'simulated network, generation 1');
if (!(await settle(node2.borrow(client2, 'req-1', 10))).ok) throw new Error('phase 2 borrow failed');

step('2', at2(), 'alpha.admit(3)', 'spend 3 of the lease');
if (!node2.tryAdmit(3).ok) throw new Error('phase 2 admission failed');

step('2', at2(), 'alpha.prepareReturn({ amount: 4 })', 'persist the 4-unit intent');
const intent2 = node2.prepareReturn('ret-1', { amount: 4 });
if (!intent2) throw new Error('phase 2 expected a partial return intent');

step('2', at2(), 'alpha.submitReturn(ret-1)', 'duplicated, out-of-order delivery');
const pending = node2.submitReturn(client2, intent2);

step('2', at2(), 'alpha.reboot()', 'generation 1 -> 2 before the confirmation lands');
node2.reboot();

const confirm2 = (await settle(pending)) as ReturnConfirm;
step('2', at2(), 'confirmation', `accepted=${confirm2.accepted} credited=${confirm2.credited} duplicate=${confirm2.duplicate ?? false}`);

const available2 = coordinator2.available('A');
const summary2 = coordinator2.leaseSummary(intent2.leaseId)!;
const archived2 = node2.accountingOf(intent2.leaseId);
const accepted2 = coordinator2.recordsOfKind('return_accepted').filter((record) => record.returnId === 'ret-1');

// ------------------------------------------------------------------ print

console.log('\nPARTIAL QUOTA RETURNS (fixed schedule)');
console.log(`window=${WINDOW}ms  skew=${SKEW}ms  global=100  tenant A=${TENANT_LIMIT}`);
line();
console.log('SCHEDULE');
for (const s of steps) {
  console.log(`  phase ${s.phase}  t=${String(s.at).padStart(5)}  ${s.action.padEnd(38)} ${s.detail}`);
}

line();
console.log('PHASE 1 — DIRECT LINK');
console.log(`  borrowed 10, spent 3, returned 4 -> coordinator credits ${confirm1.credited}`);
console.log(`  local spendable after the partial return:  ${node1.localRemaining()} (kept for admission, then spent)`);
console.log(`  node ledger consumed:                      ${node1.consumedInWindow(0)}`);
console.log(`  node accounting (granted/consumed/offered/spendable): ${JSON.stringify(node1.leaseAccounting())}`);
console.log(`  coordinator lease:  ${JSON.stringify(summary1)}`);
console.log(`  tenant A available: ${available1.tenant}  (60 - 10 + 4)`);

line();
console.log('PHASE 2 — DELAYED, DUPLICATED, WITH A REBOOT');
console.log(`  accepted returns for ret-1:  ${accepted2.length} (credited ${accepted2.map((r) => r.credited).join(', ')})`);
console.log(`  tenant A available:          ${available2.tenant}  (60 - 10 + 4, credited once)`);
console.log(`  coordinator lease:           ${JSON.stringify(summary2)}`);
console.log(`  node archived lease:         ${JSON.stringify(archived2)}`);
line();

const ok =
  confirm1.credited === 4 &&
  summary1.reportedConsumed === 6 &&
  summary1.creditedReturns === 4 &&
  summary1.outstanding === 0 &&
  accepted2.length === 1 &&
  accepted2[0]!.credited === 4 &&
  available2.tenant === TENANT_LIMIT - 10 + 4 &&
  archived2?.offered === 4 &&
  archived2?.confirmedCredit === 4;

console.log(ok ? '  => partial returns credit exactly the offered amount, once' : '  => unexpected return accounting');
if (!ok) process.exitCode = 1;
