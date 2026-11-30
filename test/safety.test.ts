import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { HlcIssuer } from '../src/issuer.ts';
import { MemoryClockStore } from '../src/store.ts';
import {
  compareTimestamps,
  logicalCapacityFor,
  type Timestamp,
} from '../src/hlc.ts';
import { IssuerStoppedError } from '../src/errors.ts';
import {
  assertCausalJournal,
  assertNoDuplicateTimestamps,
  errorCode,
  failure,
  flush,
  ManualClock,
  waitFor,
} from './support/harness.ts';

const W = 1_000_000;

describe('shutdown safety', () => {
  it('lets an in-flight durable write finish when close() is called', async () => {
    const clock = new ManualClock(W);
    const store = new MemoryClockStore();
    let releaseWrite!: () => void;
    let gated = false;
    const original = store.write.bind(store);
    store.write = async (snapshot) => {
      if (!gated) {
        gated = true;
        await new Promise<void>((resolve) => {
          releaseWrite = resolve;
        });
      }
      await original(snapshot);
    };

    const issuer = await HlcIssuer.open({
      store,
      policy: { logicalBits: 4, maxRemoteLeadMs: 100 },
      wallClock: clock.now,
    });
    const pending = issuer.issueLocal();
    await waitFor(() => typeof releaseWrite === 'function', 'persistence to begin');
    const closing = issuer.close();
    await flush();
    assert.equal(issuer.pendingCount, 1, 'nothing has settled while the write is in flight');

    releaseWrite();
    const result = await pending;
    assert.deepEqual(store.snapshot()?.clock, result.timestamp, 'the write landed durably');
    await closing;
    assert.ok(issuer.stoppedError !== null);
    // Close happened while the value was already committing: it was kept.
    const afterClose = await failure(issuer.issueLocal());
    assert.ok(afterClose instanceof IssuerStoppedError);
    assert.equal(errorCode(afterClose), 'ISSUER_STOPPED');
  });
});

/**
 * Deterministic fuzz: random local/receive traffic with wall rollbacks and a
 * sleep that advances the wall (simulating real time passing during overflow
 * waits). Every emitted timestamp must be strictly causal and unique.
 */
describe('seeded invariant fuzz', () => {
  it('holds monotonicity, causality and uniqueness across 400 operations', async () => {
    const seed = 0x9e3779b9;
    let rng = seed;
    const random = (): number => {
      // LCG (Numerical Recipes). Deterministic across runs.
      rng = (rng * 1_664_525 + 1_013_904_223) >>> 0;
      return rng / 0x1_0000_0000;
    };

    const bits = 3;
    const capacity = logicalCapacityFor(bits);
    const maxLead = 40;
    const clock = new ManualClock(W);
    const store = new MemoryClockStore();
    const issuer = await HlcIssuer.open({
      store,
      policy: { logicalBits: bits, maxRemoteLeadMs: maxLead },
      wallClock: clock.now,
      // Publishing ahead 1 ms each poll guarantees every overflow eventually lifts.
      sleep: async () => {
        clock.advance(1);
        await new Promise<void>((resolve) => setImmediate(resolve));
      },
      pollIntervalMs: 0,
    });

    const results: Timestamp[] = [];
    const rejected: number[] = [];
    for (let step = 0; step < 400; step += 1) {
      const action = random();
      if (action < 0.3) {
        // Roll the wall clock backwards (but stay non-negative).
        const rollback = 1 + Math.floor(random() * 30);
        clock.rollBack(rollback);
      } else if (action < 0.65) {
        // Receive a remote inside the accepted lead window.
        const wall = clock.now();
        const lead = Math.floor(random() * (maxLead + 1));
        const remote = { physical: wall + lead, logical: Math.floor(random() * capacity) };
        const result = await issuer.receive(remote);
        assert.ok(
          compareTimestamps(result.timestamp, remote) > 0,
          `step ${step}: result must exceed its remote`,
        );
        results.push(result.timestamp);
      } else {
        // A deliberately over-limit remote must be refused without effect.
        const wall = clock.now();
        const overLimit = { physical: wall + maxLead + 1 + Math.floor(random() * 50), logical: 0 };
        const before = issuer.snapshot();
        const error = await failure(issuer.receive(overLimit));
        assert.equal(errorCode(error), 'REMOTE_LEAD_EXCEEDED');
        assert.deepEqual(issuer.snapshot(), before, `step ${step}: refusal changed state`);
        rejected.push(step);
      }

      if (random() < 0.6) {
        results.push((await issuer.issueLocal()).timestamp);
      }
    }

    for (let index = 1; index < results.length; index += 1) {
      assert.ok(
        compareTimestamps(results[index]!, results[index - 1]!) > 0,
        `result ${index} is not strictly greater than its predecessor`,
      );
    }
    const state = issuer.snapshot();
    assert.equal(state.records.length, results.length);
    assertCausalJournal(state, bits);
    assertNoDuplicateTimestamps(state.records);
    for (const record of state.records) {
      assert.ok(record.timestamp.logical < capacity, `seq ${record.seq} escaped the bit width`);
    }
    assert.ok(rejected.length > 0, 'the fuzz must exercise at least some refusals');
    assert.ok(
      state.records.some((record) => record.overflowWait !== null),
      'the fuzz must exercise at least one overflow wait',
    );
  });
});
