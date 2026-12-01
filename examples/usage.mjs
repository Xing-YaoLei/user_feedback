/**
 * Runnable end-to-end walkthrough for feedback-message-broker (CODE-211).
 *
 * Run with:  npm run demo   (or: node examples/usage.mjs)
 *
 * It uses ManualClock so lease expiry is deterministic and requires no real
 * waiting, and prints every step of the clearing contract from the task.
 */
import { MessageBroker, ManualClock } from '../src/index.js';

const line = (title) => console.log(`\n=== ${title} ===`);
const show = (label, value) => console.log(`${label}:`, JSON.stringify(value));

const clock = new ManualClock(0);
const broker = new MessageBroker({ now: clock.now, defaultLeaseMs: 1_000 });

// Two subscriptions on the same topic: the one being cleaned and a peer.
const cleaner = broker.subscribe('orders', { subscriptionId: 'cleaner' });
const peer = broker.subscribe('orders', { subscriptionId: 'peer' });

line('1. Producers publish the initial backlog (seq 1..5)');
for (let i = 1; i <= 5; i += 1) broker.publish('orders', { orderId: i });

// Consumers on the cleaner subscription already hold two messages.
const held1 = broker.claim(cleaner.subscriptionId); // seq 1
const held2 = broker.claim(cleaner.subscriptionId); // seq 2
console.log('cleaner already claimed:', held1.seq, held2.seq);

line('2. Submit the clear request: scope freezes at acceptance cutoff = 5');
const first = broker.clearBacklog(cleaner.subscriptionId, {
  requestId: 'clear-orders-211',
  batchSize: 1, // step through the pending backlog one entry per step
});
show('first receipt', {
  cutoff: first.cutoff,
  status: first.status,
  steps: first.steps,
  sweptPending: first.progress.sweptPending,
  remaining: first.progress.remaining,
});

line('3. Producers keep publishing while clearing is in progress (seq 6, 7)');
broker.publish('orders', { orderId: 6 });
broker.publish('orders', { orderId: 7 });

line('4. Advance the clear in steps; a late nack settles an in-scope held message');
console.log('advance ->', broker.advanceClear('clear-orders-211', { batchSize: 1 }).progress.sweptPending, 'swept');
const nack = broker.nack(held2.claimId); // seq 2 failed during clearing
show('nack(seq 2)', { outcome: nack.outcome, requestId: nack.requestId, clearStatus: nack.clearStatus });
console.log('advance ->', broker.advanceClear('clear-orders-211', { batchSize: 1 }).progress.sweptPending, 'swept');

line('5. The other held message is acknowledged normally');
const ack = broker.ack(held1.claimId); // seq 1
show('ack(seq 1)', { ok: ack.ok, outcome: ack.outcome, clearStatus: ack.clearStatus });

line('6. Retry the SAME request id -> original cutoff and final result');
const retry = broker.clearBacklog(cleaner.subscriptionId, { requestId: 'clear-orders-211' });
show('replayed receipt', {
  cutoff: retry.cutoff,
  status: retry.status,
  steps: retry.steps,
  clearedTotal: retry.progress.clearedTotal,
  ackedClaimed: retry.progress.ackedClaimed,
  clearedOnFailure: retry.progress.clearedOnFailure,
});

line('7. Messages after the cutoff are still claimable by the cleaner');
for (const expected of [6, 7]) {
  const claim = broker.claim(cleaner.subscriptionId);
  console.log('cleaner claims post-cutoff seq', claim.seq, '(payload orderId', claim.payload.orderId + ')');
  broker.ack(claim.claimId);
}

line('8. The peer subscription still receives every cleared message (1..7)');
const peerSeqs = [];
for (let i = 0; i < 7; i += 1) {
  const claim = broker.claim(peer.subscriptionId);
  peerSeqs.push(claim.seq);
  broker.ack(claim.claimId);
}
console.log('peer received seqs:', peerSeqs.join(', '));

line('9. Lease-expiry rule (separate small scenario, controllable clock)');
const clock2 = new ManualClock(0);
const b2 = new MessageBroker({ now: clock2.now, defaultLeaseMs: 100 });
b2.subscribe('jobs', { subscriptionId: 'j' });
b2.publish('jobs', { job: 'a' });
b2.publish('jobs', { job: 'b' });
const held = b2.claim('j'); // seq 1, lease 100ms
b2.clearBacklog('j', { requestId: 'clear-jobs' }); // sweeps seq 2
clock2.advance(100); // lease expires exactly now
const reaped = b2.reapExpired();
show('reap after expiry inside clear scope', reaped);
show('final clear receipt', b2.getClearRequest('clear-jobs').progress);

console.log('\nDemo finished. Run `npm test` for the full assertion suite (43 tests).');
