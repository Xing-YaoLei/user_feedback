import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { HlcIssuer } from '../src/issuer.ts';
import { MemoryClockStore } from '../src/store.ts';
import { compareTimestamps, interleave, type Timestamp } from '../src/hlc.ts';
import { IssuanceCancelledError } from '../src/errors.ts';
import {
  assertCausalJournal,
  assertNoDuplicateTimestamps,
  failure,
  fmt,
  makeHookLog,
  ManualClock,
  SleepGate,
  waitFor,
} from './support/harness.ts';

/**
 * The end-to-end scenario required by the brief:
 *
 *  A small logical width, a wall clock that rolls back, a *critical* remote
 *  value that sits exactly at the accepted lead limit, one overflow wait that
 *  is cancelled, then a wall advance and a restart. The durable record must
 *  show:
 *    - causal ordering (every issued value strictly exceeds prior values and
 *      its remote value),
 *    - the instant each overflow wait was lifted (and that the cancelled wait
 *      left no record),
 *    - no duplicated timestamps after recovery.
 */

const W = 1_000_000; // arbitrary base "now"
const LOGICAL_BITS = 2; // capacity 4: exhaustion is cheap to reach
const MAX_LOGICAL = 3;
const LEAD_LIMIT_MS = 50;

function ts(physical: number, logical: number): Timestamp {
  return { physical, logical };
}

function digest(records: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(records)).digest('hex');
}

describe('required scenario: rollback + critical remote + cancelled overflow + restart', () => {
  it('produces a verifiable causal record across the whole sequence', async () => {
    const clock = new ManualClock(W);
    const gate = new SleepGate();
    const store = new MemoryClockStore();
    const { log, hooks } = makeHookLog();
    const audit = () => W; // stable audit clock keeps the record comparable

    const issuer = await HlcIssuer.open({
      store,
      policy: { logicalBits: LOGICAL_BITS, maxRemoteLeadMs: LEAD_LIMIT_MS },
      wallClock: clock.now,
      auditClock: audit,
      sleep: gate.sleep,
      pollIntervalMs: 1,
      hooks,
    });

    // --- Phase 1: exhaust the 2-bit counter at W. ---------------------------
    const local: Timestamp[] = [];
    for (let index = 0; index < 4; index += 1) {
      local.push((await issuer.issueLocal()).timestamp);
    }
    assert.deepEqual(
      local,
      [ts(W, 0), ts(W, 1), ts(W, 2), ts(W, 3)],
      'a four-wide counter fills exactly once at one physical value',
    );

    // --- Phase 2: roll the wall back by half the lead budget. --------------
    clock.rollBack(30);
    assert.equal(clock.now(), W - 30);

    // --- Phase 3: a *critical* remote, exactly at the lead limit. ----------
    // wall = W-30, limit = 50 => the maximum accepted remote physical is W+20.
    const criticalRemote = ts(W + 20, 2);
    const remoteResult = await issuer.receive(criticalRemote);
    assert.ok(
      compareTimestamps(remoteResult.timestamp, criticalRemote) > 0,
      'the accepted remote is strictly exceeded',
    );
    // state was (W,3); the remote physical leads it, so the counter continues:
    assert.deepEqual(remoteResult.timestamp, ts(W + 20, 3));
    assert.deepEqual(remoteResult.remote, criticalRemote);
    assert.equal(remoteResult.wallAtEnqueue, W - 30, 'screened against the rolled-back wall');
    assert.equal(remoteResult.kind, 'receive');

    // One millisecond past the limit must be refused with no clock change.
    const rejectedBefore = issuer.snapshot();
    const refused = await failure(issuer.receive(ts(W + 21, 0)));
    assert.equal((refused as { code?: string }).code, 'REMOTE_LEAD_EXCEEDED');
    assert.deepEqual(issuer.snapshot(), rejectedBefore, 'refused remote left the clock untouched');
    assert.equal(issuer.nextSeq, 5, 'the refused remote consumed no sequence');
    assert.equal(log.cancels.length, 0);

    // --- Phase 4: the clock is saturated at W+20; cancel an overflow wait. --
    assert.equal(issuer.lastTimestamp?.physical, W + 20);
    assert.equal(issuer.lastTimestamp?.logical, MAX_LOGICAL);
    const controller = new AbortController();
    const cancelledWait = issuer.issueLocal({ signal: controller.signal });
    await waitFor(() => gate.pendingSleepers === 1, 'cancellable overflow wait parked');
    const recordsBeforeCancel = issuer.snapshot().records.length;
    controller.abort();
    const cancelError = await failure(cancelledWait);
    assert.ok(cancelError instanceof IssuanceCancelledError);
    assert.equal(issuer.snapshot().records.length, recordsBeforeCancel, 'cancelled wait is not recorded');
    assert.equal(issuer.isStopped, false);
    const cancelledEnds = log.ends.filter((entry) => entry.outcome === 'cancelled');
    assert.ok(cancelledEnds.length >= 1, 'the cancellation is observable in the wait log');
    assert.equal(
      cancelledEnds.at(-1)?.event.resolvedAtWall,
      null,
      'a cancelled wait was never lifted',
    );

    // --- Phase 5: advance the wall; the counter resets. -------------------
    clock.set(W + 21);
    const afterAdvance = await issuer.issueLocal();
    assert.deepEqual(afterAdvance.timestamp, ts(W + 21, 0));
    assert.equal(afterAdvance.overflowWait, null);

    // Fill W+21 to exhaustion, then park one final wait and let the wall lift it.
    for (let index = 0; index < MAX_LOGICAL; index += 1) await issuer.issueLocal();
    assert.equal(issuer.lastTimestamp?.logical, MAX_LOGICAL);
    const finalWait = issuer.issueLocal();
    await waitFor(() => gate.pendingSleepers === 1, 'final wait parked');
    const waitStartedAt = gate.pendingSleepers;
    assert.equal(waitStartedAt, 1);
    clock.set(W + 22);
    gate.releaseAll();
    const finalResult = await finalWait;
    assert.deepEqual(finalResult.timestamp, ts(W + 22, 0));
    assert.ok(finalResult.overflowWait !== null);
    assert.equal(finalResult.overflowWait.atPhysical, W + 21, 'wait started at saturated physical');
    assert.equal(finalResult.overflowWait.resolvedAtWall, W + 22, 'wait lifted when wall passed it');
    assert.ok(finalResult.overflowWait.resolvedAtWall > finalResult.overflowWait.atPhysical);
    const resolvedEnds = log.ends.filter((entry) => entry.outcome === 'resolved');
    assert.ok(resolvedEnds.length >= 1, 'the successful lift is observable in the wait log');

    // --- Phase 6: inspect the durable record before restart. ---------------
    const before = store.snapshot();
    assert.ok(before !== null);
    assertCausalJournal(before, LOGICAL_BITS);
    assertNoDuplicateTimestamps(before.records);
    for (const record of before.records) {
      assert.ok(
        record.timestamp.logical <= MAX_LOGICAL,
        `logical ${record.timestamp.logical} exceeded the 2-bit width at seq ${record.seq}`,
      );
      if (record.overflowWait !== null) {
        assert.ok(
          record.overflowWait.resolvedAtWall > record.overflowWait.atPhysical,
          `seq ${record.seq} reports a lift that did not exceed saturation`,
        );
      }
    }
    const digestBefore = digest(before.records);
    const seqCount = before.records.length;
    const lastBefore = before.clock;
    assert.ok(lastBefore !== null);
    assert.equal(seqCount, 10); // 4 burst + 1 receive + 1 reset + 3 fill + 1 lifted

    // --- Phase 7: restart, roll the wall backward, continue. ---------------
    clock.rollBack(2); // reopen behind the last issued physical
    const reopened = await HlcIssuer.open({
      store,
      policy: { logicalBits: LOGICAL_BITS, maxRemoteLeadMs: LEAD_LIMIT_MS },
      wallClock: clock.now,
      auditClock: audit,
      sleep: gate.sleep,
      pollIntervalMs: 1,
      hooks,
    });
    assert.deepEqual(reopened.lastTimestamp, lastBefore);
    assert.equal(reopened.nextSeq, seqCount);

    // The first issuance after restart must strictly exceed every prior value.
    const afterRestart = await reopened.issueLocal();
    assert.ok(compareTimestamps(afterRestart.timestamp, lastBefore) > 0);
    assert.equal(afterRestart.seq, seqCount);

    // Continue for several more, including one more receive, verifying causality.
    clock.set(W + 23); // wall advances past the rolled-back physical
    for (let index = 0; index < 3; index += 1) await reopened.issueLocal();
    const remoteAfter = await reopened.receive(ts(W + 30, 0));
    assert.ok(compareTimestamps(remoteAfter.timestamp, ts(W + 30, 0)) > 0);

    // --- Phase 8: final record checks. -------------------------------------
    const finalState = store.snapshot();
    assert.ok(finalState !== null);
    assertCausalJournal(finalState, LOGICAL_BITS);
    assertNoDuplicateTimestamps(finalState.records);
    assert.equal(finalState.records.length, seqCount + 5);
    assert.equal(
      digest(finalState.records.slice(0, seqCount)),
      digestBefore,
      'restart must not rewrite earlier journal entries',
    );
    for (const record of finalState.records) {
      if (record.remote !== null) {
        assert.ok(
          compareTimestamps(record.timestamp, record.remote) > 0,
          `seq ${record.seq} does not exceed its remote ${fmt(record.remote)}`,
        );
      }
      assert.equal(record.interleaved, interleave(record.timestamp, LOGICAL_BITS).toString());
    }

    // The restart value continues from the pre-restart head with no gap.
    const preRestart = finalState.records[seqCount - 1]!;
    const postRestart = finalState.records[seqCount]!;
    assert.ok(compareTimestamps(postRestart.timestamp, preRestart.timestamp) > 0);
    assert.equal(postRestart.seq, preRestart.seq + 1);

    // Every overflow wait that reached the durable record has a lift instant
    // strictly greater than the saturation point it waited past.
    const recordedWaits = finalState.records.filter((record) => record.overflowWait !== null);
    assert.ok(recordedWaits.length >= 1, 'the resolved wait survives restart in the journal');

    await reopened.close();
  });
});
