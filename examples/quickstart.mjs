#!/usr/bin/env node
/**
 * Quickstart: reproduce the CODE-213 headline scenario with a controllable clock.
 *
 * A batch of three messages is published. The first and third are acknowledged
 * first; the second's lease reaches its deadline and is claimed again alone,
 * keeping its original batch id and position and receiving a fresh credential.
 * The late ack with the old credential is rejected; the new one succeeds.
 *
 * Run: npm run demo  (or: node examples/quickstart.mjs)
 */

import { Broker, ManualClock } from '../src/index.js';

const log = (label, value) => {
  console.log(`\n== ${label} ==`);
  console.log(typeof value === 'string' ? value : JSON.stringify(value, null, 2));
};

const clock = new ManualClock(0);
const broker = new Broker({ clock, leaseMs: 1000 });

// 1) Publisher sends a batch of three.
const batch = broker.publishBatch(['message-1', 'message-2', 'message-3']);
log('发布批次', { batchId: batch.batchId, positions: batch.items.map((i) => i.position) });

// 2) A subscriber claims the batch; each item gets its own credential.
const claim = broker.claimBatch({ maxItems: 3, workerId: 'worker-A' });
const [first, second, third] = claim.items;
log('首次领取', claim.items.map((i) => ({ position: i.position, credential: i.credential })));

// 3) The first and third are processed and confirmed first.
log('确认第 1 条', broker.ack(first.credential));
log('确认第 3 条', broker.ack(third.credential));

// 4) Time passes; the second item's claim deadline arrives.
clock.advance(1000);
const expired = broker.sweepExpired();
log('到达领取期限后清扫', expired.map((e) => ({ batchId: e.batchId, position: e.position })));

// 5) Reassemble a claim batch: only the unsettled second item is claimable.
const redelivery = broker.claimBatch({ maxItems: 10, workerId: 'worker-B' });
log('再次领取（单独第 2 条，保留原批次号与位置、发新凭证）', redelivery.items.map((i) => ({
  batchId: i.batchId,
  position: i.position,
  payload: i.payload,
  attempt: i.attempt,
  newCredential: i.credential,
  oldCredential: second.credential,
  credentialRotated: i.credential !== second.credential,
})));

// 6) A late ack carrying the OLD credential is rejected by credential fencing.
try {
  broker.ack(second.credential);
  log('旧凭证晚到确认', '意外成功（不应发生）');
} catch (err) {
  log('旧凭证晚到确认被拒绝', { code: err.code, message: err.message });
}

// 7) The new credential confirms the redelivered item.
log('用新凭证确认第 2 条', broker.ack(redelivery.items[0].credential));
log('最终统计', broker.stats());
