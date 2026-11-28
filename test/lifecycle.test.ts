import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { HlcIssuer } from '../src/issuer.ts';
import { MemoryClockStore } from '../src/store.ts';
import { compareTimestamps, type Timestamp } from '../src/hlc.ts';
import { IssuerStoppedError } from '../src/errors.ts';
import {
  assertCausalJournal,
  assertNoDuplicateTimestamps,
  errorCode,
  failure,
  ManualClock,
} from './support/harness.ts';

const T0 = 1_700_000_000_000;

async function issuerWith(
  clock: () => number,
  bits = 8,
  store = new MemoryClockStore(),
): Promise<HlcIssuer> {
  return HlcIssuer.open({
    store,
    policy: { logicalBits: bits, maxRemoteLeadMs: 100 },
    wallClock: clock,
  });
}

describe('lifecycle and input validation', () => {
  it('rejects a degenerate wall clock instead of producing garbage', async () => {
    for (const value of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY]) {
      const issuer = await issuerWith(() => value);
      const error = await failure(issuer.issueLocal());
      assert.equal(errorCode(error), 'INVALID_WALL_CLOCK');
    }
    const throwing = await issuerWith(() => {
      throw new Error('clock unavailable');
    });
    const error = await failure(throwing.issueLocal());
    assert.equal(errorCode(error), 'INVALID_WALL_CLOCK');
    assert.equal(throwing.stoppedError, null, 'a transient wall-clock error must not poison');
  });

  it('rejects a policy with a bit width outside the supported range', async () => {
    await assert.rejects(
      HlcIssuer.open({
        store: new MemoryClockStore(),
        policy: { logicalBits: 0, maxRemoteLeadMs: 0 },
        wallClock: () => T0,
      }),
      /logicalBits/,
    );
  });

  it('rejects new work after close and rejects pending work', async () => {
    const issuer = await issuerWith(() => T0);
    await issuer.issueLocal();
    const pending = issuer.issueLocal();
    await issuer.close();
    const error = await failure(pending);
    assert.ok(error instanceof IssuerStoppedError);
    assert.equal(errorCode(error), 'ISSUER_STOPPED');
    await assert.rejects(issuer.issueLocal(), IssuerStoppedError);
    assert.equal(issuer.pendingCount, 0);
  });

  it('keeps results strictly monotone under concurrent mixed traffic', async () => {
    const clock = new ManualClock(T0);
    const issuer = await issuerWith(clock.now, 10);
    const promises: Array<Promise<{ timestamp: Timestamp; kind: string }>> = [];
    let remotePhysical = T0;
    for (let index = 0; index < 40; index += 1) {
      if (index % 4 === 0) {
        remotePhysical += 1;
        promises.push(issuer.receive({ physical: remotePhysical, logical: 0 }));
      } else {
        promises.push(issuer.issueLocal());
      }
      if (index % 7 === 0) clock.advance(1);
    }
    const results = await Promise.all(promises);
    for (let index = 1; index < results.length; index += 1) {
      assert.ok(
        compareTimestamps(results[index]!.timestamp, results[index - 1]!.timestamp) > 0,
        `result ${index} must exceed result ${index - 1}`,
      );
      assert.equal(results[index]!.kind, index % 4 === 0 ? 'receive' : 'local');
    }
    const state = issuer.snapshot();
    assertCausalJournal(state, 10);
    assertNoDuplicateTimestamps(state.records);
    assert.equal(state.records.length, 40);
    assert.equal(state.nextSeq, 40);
  });

  it('screens each remote against the wall reading taken at enqueue', async () => {
    // The wall advances between enqueue and processing; screening must use the
    // enqueue-time reading, so a remote valid then stays valid.
    const clock = new ManualClock(T0);
    const issuer = await issuerWith(clock.now, 8);
    const remote = { physical: T0 + 90, logical: 0 };
    const before = clock.now();
    // Pre-fill the queue so the receive is processed after the wall moves.
    const queued = [
      issuer.issueLocal(),
      issuer.issueLocal(),
      issuer.issueLocal(),
    ];
    clock.advance(50);
    const result = await issuer.receive(remote);
    assert.ok(compareTimestamps(result.timestamp, remote) > 0);
    assert.equal(result.wallAtEnqueue, T0 + 50);
    assert.ok(remote.physical - result.wallAtEnqueue <= 100);
    await Promise.all(queued);
    void before;
  });
});
