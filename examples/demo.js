'use strict';

/**
 * End-to-end walkthrough of the delivery contract.
 *
 * Run with:  npm run demo
 *
 * The clock is manual so expiry is visible in the output, and all temporary
 * files live under ./demo-work (removed at the end).
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { PayloadStore, createBroker, ClaimStatus } = require('../src');

async function main() {
  const workDir = path.join(__dirname, 'demo-work');
  await fsp.rm(workDir, { recursive: true, force: true });
  const store = new PayloadStore({ dir: path.join(workDir, 'payloads'), chunkSize: 12 });
  await store.init();

  let clock = 1_000;
  const now = () => clock;
  const broker = createBroker({ store, now, ttl: 500 });

  const body = 'header-first delivery keeps one body for every subscriber. '.repeat(4);

  console.log('1. publish stores the body once and returns the header.');
  const header = broker.publish('msg-1', body, { subscribers: ['alice', 'bob'] });
  console.log('   header:', header);
  console.log('   payload files on disk:', (await store.listFiles()).length);

  console.log('\n2. Subscribers receive the header plus a claim (not the body).');
  const { claim } = broker.dispatch('msg-1', 'alice');
  console.log('   claim:', claim);

  console.log('\n3. Alice opens a chunked read; only the first chunk is consumed now.');
  const reader = await broker.openBody('msg-1', 'alice', { claim: claim.token });
  const iterator = reader[Symbol.asyncIterator]();
  const head = await iterator.next();
  console.log(`   first chunk (${head.value.length} bytes): ${JSON.stringify(head.value.toString())}`);

  console.log('\n4. Alice acks, Bob times out, then the clock moves past the claim TTL.');
  broker.ack('msg-1', 'alice');
  clock += 100;
  broker.timeout('msg-1', 'bob');
  clock += 10_000;
  broker.maintenance();
  console.log('   payload still on disk:', broker.live('msg-1'), '(Bob may retry)');

  console.log('\n5. The already-open read continues after both rounds ended.');
  const rest = [];
  for (;;) {
    const step = await iterator.next();
    if (step.done) break;
    rest.push(step.value);
  }
  const whole = Buffer.concat([head.value, ...rest]);
  console.log('   reassembled body matches:', whole.toString() === body);

  console.log('\n6. A brand-new claim for Bob reads the complete body from byte 0.');
  const retry = broker.dispatch('msg-1', 'bob').claim;
  console.log('   new claim status:', retry.status, 'attempt:', retry.attempt);
  const again = await broker.readBody('msg-1', 'bob', { claim: retry.token });
  console.log('   full body matches:', again.toString() === body);

  console.log('\n7. A stale token can no longer open a new read.');
  const stale = broker.inspectClaim(claim.token);
  console.log('   old claim status:', stale.status, `(expected ${ClaimStatus.USED})`);
  try {
    await broker.openBody('msg-1', 'alice', { claim: claim.token });
  } catch (error) {
    console.log('   reopen rejected:', error.code);
  }

  console.log('\n8. After everyone confirms, the body is reclaimed.');
  broker.ack('msg-1', 'bob');
  await broker.reclaimed('msg-1');
  console.log('   payload still on disk:', broker.live('msg-1'));
  console.log('   payload files on disk:', (await store.listFiles()).length);

  await fsp.rm(workDir, { recursive: true, force: true });
  console.log('\nDone. Temporary files removed.');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
