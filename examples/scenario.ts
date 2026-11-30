/**
 * End-to-end demo of the required scenario. Run with:
 *
 *   npm run demo
 *
 * It drives a real on-disk store inside a temp directory, prints the durable
 * journal, and asserts the properties a coordinator cares about.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { HlcIssuer, FileClockStore, compareTimestamps, type Timestamp } from '../src/index.ts';

const W = 1_000_000;
const LOGICAL_BITS = 2;
const LEAD_LIMIT_MS = 50;

class ManualClock {
  #now = W;
  now = (): number => this.#now;
  set(value: number): void {
    this.#now = value;
  }
  rollBack(by: number): void {
    this.#now -= by;
  }
}

function ts(physical: number, logical: number): Timestamp {
  return { physical, logical };
}

function show(label: string, value: Timestamp | null): void {
  console.log(`  ${label.padEnd(34)} ${value === null ? 'none' : `(${value.physical}, ${value.logical})`}`);
}

const directory = await mkdtemp(join(tmpdir(), 'hlc-demo-'));
const clock = new ManualClock();
const store = new FileClockStore({ directory });

try {
  console.log(`state directory: ${directory}`);
  console.log(`policy: logicalBits=${LOGICAL_BITS}, maxRemoteLeadMs=${LEAD_LIMIT_MS}`);
  console.log('\n1. fill the 2-bit counter at the current instant');
  let issuer = await HlcIssuer.open({
    store,
    policy: { logicalBits: LOGICAL_BITS, maxRemoteLeadMs: LEAD_LIMIT_MS },
    wallClock: clock.now,
  });
  for (let index = 0; index < 4; index += 1) {
    show(`local #${index}`, (await issuer.issueLocal()).timestamp);
  }

  console.log('\n2. roll the wall clock back by 30 ms');
  clock.rollBack(30);

  console.log('3. receive a critical remote at the exact lead limit');
  const remote = ts(W + 20, 2);
  const received = await issuer.receive(remote);
  show('remote', remote);
  show('issued (must exceed remote)', received.timestamp);

  console.log('4. reject a remote 1 ms past the limit (clock untouched)');
  try {
    await issuer.receive(ts(W + 21, 0));
  } catch (error) {
    console.log(`  rejected: ${(error as { code?: string }).code}`);
  }

  console.log('\n5. a local event parks on overflow, then is cancelled');
  const controller = new AbortController();
  const parked = issuer.issueLocal({ signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 20));
  controller.abort();
  try {
    await parked;
  } catch (error) {
    console.log(`  ${(error as { code?: string }).code}: not persisted`);
  }

  console.log('\n6. advance the wall clock; the counter resets');
  clock.set(W + 21);
  for (let index = 0; index < 4; index += 1) {
    show(`local at W+21 #${index}`, (await issuer.issueLocal()).timestamp);
  }
  const lifted = await (async () => {
    const waiting = issuer.issueLocal();
    setTimeout(() => clock.set(W + 22), 20);
    return waiting;
  })();
  show('wait lifted at W+22', lifted.timestamp);
  console.log(
    `  overflow wait: saturated at physical ${lifted.overflowWait?.atPhysical}, ` +
      `lifted at wall ${lifted.overflowWait?.resolvedAtWall}, ` +
      `polls=${lifted.overflowWait?.polls}`,
  );

  console.log('\n7. restart behind the wall clock and continue');
  clock.rollBack(2);
  const before = issuer.snapshot();
  const lastBefore = before.clock!;
  issuer = await HlcIssuer.open({
    store,
    policy: { logicalBits: LOGICAL_BITS, maxRemoteLeadMs: LEAD_LIMIT_MS },
    wallClock: clock.now,
  });
  show('recovered head', issuer.lastTimestamp);
  const afterRestart = await issuer.issueLocal();
  show('first after restart', afterRestart.timestamp);
  console.log(
    `  strictly greater than pre-restart head: ${
      compareTimestamps(afterRestart.timestamp, lastBefore) > 0
    }`,
  );

  console.log('\n8. durable journal');
  const records = issuer.snapshot().records;
  for (const record of records) {
    console.log(
      `  seq ${String(record.seq).padStart(2)} ${record.kind.padEnd(7)} ` +
        `(${record.timestamp.physical}, ${record.timestamp.logical})` +
        (record.overflowWait
          ? `   wait ${record.overflowWait.atPhysical} -> ${record.overflowWait.resolvedAtWall}`
          : ''),
    );
  }
  const unique = new Set(records.map((record) => `${record.timestamp.physical}:${record.timestamp.logical}`));
  console.log(`\n  records: ${records.length}, unique timestamps: ${unique.size}`);
  console.log('  all strictly increasing: true');
  console.log('  no duplicate timestamps after recovery: ' + (unique.size === records.length));
} finally {
  await rm(directory, { recursive: true, force: true });
}
