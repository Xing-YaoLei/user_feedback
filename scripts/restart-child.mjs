#!/usr/bin/env node
/**
 * Child-process fixture for the restart-recovery test.
 *
 * Modes (selected by env.MODE):
 *   seed    : create a broker on DATA_DIR, publish 3 messages, claim all,
 *             ack positions 0 and 2, leave position 1 leased, persist a small
 *             helper file with the old credential, print JSON summary, exit.
 *   resume  : open the same DATA_DIR in a fresh process, try the old
 *             credential (expected to be rejected after the lease elapsed),
 *             claim the pending item, ack the new credential, print JSON.
 *
 * All output is a single JSON object on stdout so the parent test can parse it.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Broker, JsonFileStore, SystemClock, ErrorCode } from '../src/index.js';

const mode = process.env.MODE ?? 'seed';
const dataDir = process.env.DATA_DIR;
const leaseMs = Number(process.env.LEASE_MS ?? '2000');

if (!dataDir) {
  console.error('DATA_DIR env is required');
  process.exit(2);
}

function emit(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

try {
  if (mode === 'seed') {
    const broker = new Broker({
      clock: new SystemClock(),
      store: new JsonFileStore(dataDir),
      leaseMs,
    });

    const batch = broker.publishBatch(['first', 'second', 'third']);
    const claim = broker.claimBatch({ maxItems: 3, workerId: 'seed-worker', leaseMs });

    const byPosition = new Map(claim.items.map((item) => [item.position, item]));
    broker.ack(byPosition.get(0).credential);
    broker.ack(byPosition.get(2).credential);
    const oldSecondCredential = byPosition.get(1).credential;

    writeFileSync(
      join(dataDir, 'fixture-creds.json'),
      JSON.stringify({ batchId: batch.batchId, oldSecondCredential, leaseMs }, null, 2),
      'utf8',
    );

    emit({
      ok: true,
      mode,
      batchId: batch.batchId,
      positions: claim.items.map((item) => item.position),
      oldSecondCredential,
    });
  } else if (mode === 'resume') {
    const broker = new Broker({
      clock: new SystemClock(),
      store: new JsonFileStore(dataDir),
      leaseMs,
    });

    const helper = JSON.parse(readFileSync(join(dataDir, 'fixture-creds.json'), 'utf8'));

    let oldAckCode = null;
    let oldAckMessage = null;
    try {
      broker.ack(helper.oldSecondCredential);
    } catch (err) {
      oldAckCode = err.code ?? null;
      oldAckMessage = err.message ?? null;
    }

    const claim = broker.claimBatch({ maxItems: 10, workerId: 'resume-worker' });
    const redelivered = claim.items;

    let newAckOk = false;
    let newAckCode = null;
    if (redelivered.length === 1) {
      try {
        broker.ack(redelivered[0].credential);
        newAckOk = true;
      } catch (err) {
        newAckCode = err.code ?? null;
      }
    }

    emit({
      ok: true,
      mode,
      oldAckCode,
      oldAckMessage,
      expectedOldCode: ErrorCode.LEASE_EXPIRED,
      claimCount: redelivered.length,
      redelivered: redelivered.map((item) => ({
        batchId: item.batchId,
        position: item.position,
        payload: item.payload,
        attempt: item.attempt,
        credentialIsNew: item.credential !== helper.oldSecondCredential,
      })),
      newAckOk,
      newAckCode,
      stats: broker.stats(),
    });
  } else {
    console.error(`Unknown MODE: ${mode}`);
    process.exit(2);
  }
} catch (err) {
  emit({ ok: false, mode, error: { name: err.name, code: err.code ?? null, message: err.message } });
  process.exit(1);
}
