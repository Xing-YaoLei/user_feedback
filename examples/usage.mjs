/**
 * Runnable end-to-end demo for temp-queue-grace-rebuild (CODE-217).
 *
 * Run:  npm run demo
 *
 * It uses the default real timers with a short grace window and walks through:
 *   1. create queue "orders" (generation 1), publish a backlog;
 *   2. subscriber leaves -> grace starts;
 *   3. a switching client reconnects inside the window -> reclaim revoked,
 *      backlog drained;
 *   4. the subscriber leaves again and the grace is allowed to expire ->
 *      the instance closes and a waiting get gets the closed result;
 *   5. the same name is rebuilt immediately as generation 2;
 *   6. old-generation callbacks are generation-tagged and never touch gen 2.
 */

import { QueueManager } from '../src/index.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const line = (label, value) => console.log(`  ${label.padEnd(28)} ${value}`);

async function main() {
  const events = [];
  const manager = new QueueManager({
    graceMs: 250,
    onReclaim: (info) => {
      events.push(`reclaim callback: ${info.id} reason=${info.reason} backlog=${info.backlogRemaining}`);
    },
  });
  manager.on('queue:created', (s) => events.push(`created ${s.id}`));
  manager.on('queue:closed', (s) => events.push(`closed  ${s.id} reason=${s.closeReason}`));

  console.log('\n[1] create "orders" generation 1 and publish three messages');
  const q1 = manager.createQueue('orders');
  for (const body of ['order-1', 'order-2', 'order-3']) q1.publish(body);
  line('generation', q1.generation);
  line('backlog', q1.snapshot().backlogLength);

  console.log('\n[2] subscriber conn-A leaves -> grace window starts (250ms)');
  const connA = q1.subscribe({ id: 'conn-A' });
  await connA.unsubscribe();
  line('phase', q1.snapshot().phase);
  line('deadlineAt', q1.snapshot().graceDeadlineAt);

  console.log('\n[3] after 120ms the switching client reconnects as conn-B');
  await sleep(120);
  const connB = q1.subscribe({ id: 'conn-B' });
  line('phase after reconnect', q1.snapshot().phase);
  line('grace revoked', 'yes (grace:cancelled)');

  console.log('\n[4] reconnecting client drains the original backlog via get()');
  for (let i = 0; i < 3; i += 1) {
    const result = await q1.get();
    console.log(`    get -> ${result.outcome}: ${result.message?.payload ?? ''}`);
  }

  console.log('\n[5] conn-B leaves again; wait for the restarted grace to expire');
  await connB.unsubscribe();
  const waiting = q1.get(); // a waiter with no messages left
  await sleep(320);
  const closure = await waiting;
  line('waiting get result', `${closure.outcome} (${closure.reason}) gen=${closure.generation}`);
  line('q1 state', `${q1.state} / ${q1.closeReason}`);

  console.log('\n[6] immediately rebuild the same name -> generation 2');
  const q2 = manager.createQueue('orders');
  line('new instance', q2.id);
  line('new backlog', q2.snapshot().backlogLength);
  q2.publish('order-gen2-1');
  const msg = await q2.get();
  line('gen2 get', `${msg.outcome}: ${msg.message.payload}`);

  console.log('\n[7] event / callback trace (old callbacks stay on generation 1)');
  for (const event of events) console.log(`    - ${event}`);

  await manager.dispose();
  console.log('\nDemo complete.\n');
}

main().catch((error) => {
  console.error('Demo failed:', error);
  process.exitCode = 1;
});
