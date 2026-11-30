import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { HlcIssuer } from '../src/issuer.ts';
import { MemoryClockStore } from '../src/store.ts';
import {
  ClockWriteError,
  InvalidPolicyError,
  IssuanceCancelledError,
  IssuerStoppedError,
} from '../src/errors.ts';
import { compareTimestamps, type Timestamp } from '../src/hlc.ts';
import type { PersistedState } from '../src/state.ts';
import {
  assertCausalJournal,
  assertNoDuplicateTimestamps,
  errorCode,
  failure,
  flush,
  makeHookLog,
  ManualClock,
  SleepGate,
  waitFor,
} from './support/harness.ts';

const T0 = 1_700_000_000_000;

function ts(physical: number, logical: number): Timestamp {
  return { physical, logical };
}

interface Rig {
  readonly issuer: HlcIssuer;
  readonly clock: ManualClock;
  readonly store: MemoryClockStore;
  readonly gate: SleepGate;
}

async function makeIssuer(options: {
  clock?: ManualClock;
  store?: MemoryClockStore;
  logicalBits?: number;
  gate?: SleepGate;
} = {}): Promise<Rig> {
  const clock = options.clock ?? new ManualClock(T0);
  const store = options.store ?? new MemoryClockStore();
  const gate = options.gate ?? new SleepGate();
  const { hooks } = makeHookLog();
  const issuer = await HlcIssuer.open({
    store,
    policy: { logicalBits: options.logicalBits ?? 8, maxRemoteLeadMs: 200 },
    wallClock: clock.now,
    sleep: gate.sleep,
    pollIntervalMs: 1,
    hooks,
  });
  return { issuer, clock, store, gate };
}

describe('local batch issuance', () => {
  it('returns a strictly increasing group from one durable snapshot', async () => {
    const { issuer, store } = await makeIssuer({ logicalBits: 8 });
    const results = await issuer.issueLocalBatch(5);

    assert.equal(results.length, 5);
    assert.deepEqual(
      results.map((r) => r.timestamp),
      [ts(T0, 0), ts(T0, 1), ts(T0, 2), ts(T0, 3), ts(T0, 4)],
    );
    assert.deepEqual(
      results.map((r) => r.seq),
      [0, 1, 2, 3, 4],
    );
    for (let index = 1; index < results.length; index += 1) {
      assert.ok(
        compareTimestamps(results[index]!.timestamp, results[index - 1]!.timestamp) > 0,
      );
    }

    // The whole group lands in a single write carrying the full journal.
    assert.equal(store.writes.length, 1);
    const snapshot = store.snapshot();
    assert.ok(snapshot !== null);
    assert.equal(snapshot.records.length, 5);
    assert.equal(snapshot.nextSeq, 5);
    assert.deepEqual(snapshot.clock, ts(T0, 4));
    assertCausalJournal(snapshot, 8);
    assertNoDuplicateTimestamps(snapshot.records);
    await waitFor(() => issuer.pendingCount === 0, 'pump to settle');
    assert.equal(issuer.nextSeq, 5);
  });

  it('occupies exactly one slot in the serial queue and stays ahead of later tickets', async () => {
    const { issuer } = await makeIssuer({ logicalBits: 8 });
    const order: string[] = [];
    const batch = issuer.issueLocalBatch(4).then((r) => {
      order.push('batch');
      return r;
    });
    const single = issuer.issueLocal().then((r) => {
      order.push('single');
      return r;
    });
    // Enqueued while the batch is active: the batch takes one slot, the
    // single ticket the next one.
    assert.equal(issuer.pendingCount, 2);

    const [batchResults, singleResult] = await Promise.all([batch, single]);
    assert.deepEqual(order, ['batch', 'single']);
    assert.deepEqual(
      batchResults.map((r) => r.timestamp.logical),
      [0, 1, 2, 3],
    );
    assert.deepEqual(singleResult.timestamp, ts(T0, 4));
    assert.equal(singleResult.seq, 4);
  });

  it('parks the whole group on counter exhaustion and resumes when the wall advances', async () => {
    const clock = new ManualClock(T0);
    const gate = new SleepGate();
    const { issuer, store } = await makeIssuer({ clock, gate, logicalBits: 2 });

    // Capacity is 4. A batch of 6 fills T0 (logical 0..3), then must wait.
    const batchPromise = issuer.issueLocalBatch(6);
    await waitFor(() => gate.pendingSleepers === 1, 'batch overflow wait');

    // Nothing from the group is visible while it waits.
    assert.equal(store.snapshot(), null, 'no snapshot exists before the group commits');
    assert.equal(issuer.lastTimestamp, null);
    assert.equal(issuer.nextSeq, 0);

    // Polling without wall progress keeps it parked.
    gate.releaseAll();
    await waitFor(() => gate.pendingSleepers === 1, 'second batch poll');
    assert.equal(store.snapshot(), null, 'still no snapshot while parked');

    // Wall advances: the last two members land at T0+1 and the group commits.
    clock.set(T0 + 1);
    gate.releaseAll();
    const results = await batchPromise;
    assert.deepEqual(
      results.map((r) => r.timestamp),
      [
        ts(T0, 0),
        ts(T0, 1),
        ts(T0, 2),
        ts(T0, 3),
        ts(T0 + 1, 0),
        ts(T0 + 1, 1),
      ],
    );
    // Only the member that lifted the saturation carries an overflow wait.
    assert.equal(results[4]!.overflowWait?.atPhysical, T0);
    assert.equal(results[4]!.overflowWait?.resolvedAtWall, T0 + 1);
    assert.ok((results[4]!.overflowWait?.polls ?? 0) >= 2);
    assert.equal(results[5]!.overflowWait, null);

    const snapshot = store.snapshot();
    assert.ok(snapshot !== null);
    assert.equal(store.writes.length, 1, 'the group still commits in one write');
    assert.equal(snapshot.records.length, 6);
    assert.deepEqual(snapshot.clock, ts(T0 + 1, 1));
    assertCausalJournal(snapshot, 2);
    assertNoDuplicateTimestamps(snapshot.records);
  });

  it('leaves the pre-batch durable state untouched when the waiting group is cancelled', async () => {
    // The brief: drive the counter to half a batch, enqueue a batch that must
    // wait partway through, cancel it, and verify nothing moved on disk.
    const clock = new ManualClock(T0);
    const gate = new SleepGate();
    const { issuer, store } = await makeIssuer({ clock, gate, logicalBits: 2 });

    // Fill half of the upcoming batch's head room at T0.
    const prefix = await issuer.issueLocalBatch(2);
    assert.deepEqual(
      prefix.map((r) => r.timestamp),
      [ts(T0, 0), ts(T0, 1)],
    );
    const before = store.snapshot();
    assert.ok(before !== null);
    assert.deepEqual(before.clock, ts(T0, 1));

    // A batch of 4 can only fit two more values at T0 (logical 2, 3); the rest
    // must wait for the wall to move. Cancel while it is parked.
    const controller = new AbortController();
    const waitingBatch = issuer.issueLocalBatch(4, { signal: controller.signal });
    await waitFor(() => gate.pendingSleepers === 1, 'cancellable batch wait parked');
    controller.abort();
    const error = await failure(waitingBatch);
    assert.ok(error instanceof IssuanceCancelledError);
    assert.equal(errorCode(error), 'CANCELLED');

    // The durable state is byte-for-byte the pre-batch value.
    assert.deepEqual(store.snapshot(), before, 'cancelled batch left no durable trace');
    assert.equal(issuer.isStopped, false, 'cancellation does not poison the issuer');
    await waitFor(() => issuer.pendingCount === 0, 'cancelled batch to leave the pump');

    // A queued batch can also be cancelled before it ever activates. Hold an
    // active (parked) ticket so the next batch is guaranteed to be queued.
    // The clock still sits at T0 where logical 2 and 3 remain, so two singles
    // saturate the physical value and a third one parks.
    await issuer.issueLocal();
    await issuer.issueLocal();
    assert.deepEqual(store.snapshot()?.clock, ts(T0, 3));
    const stateAtSaturation = store.snapshot();
    const parked = issuer.issueLocal();
    await waitFor(() => gate.pendingSleepers === 1, 'parked single ticket');
    const queuedController = new AbortController();
    const queuedBatch = issuer.issueLocalBatch(3, { signal: queuedController.signal });
    await waitFor(() => issuer.pendingCount === 2, 'queued batch to take a slot');
    queuedController.abort();
    const queuedError = await failure(queuedBatch);
    assert.ok(queuedError instanceof IssuanceCancelledError);
    assert.deepEqual(store.snapshot(), stateAtSaturation, 'the queued batch wrote nothing');

    // Release the parked single ticket and confirm issuance continues from the
    // last confirmed state: the wall lifts the saturation at T0.
    clock.set(T0 + 5);
    gate.releaseAll();
    const after = await parked;
    assert.deepEqual(after.timestamp, ts(T0 + 5, 0));
    assert.deepEqual(store.snapshot()?.clock, ts(T0 + 5, 0));
  });

  it('resumes from the confirmed head after a restart following a cancelled batch', async () => {
    const clock = new ManualClock(T0);
    const gate = new SleepGate();
    const store = new MemoryClockStore();
    const first = await makeIssuer({ clock, store, gate, logicalBits: 2 });

    // Drive the counter to exactly half of a four-wide batch's head room.
    const prefix = await first.issuer.issueLocalBatch(2);
    assert.equal(prefix.length, 2);
    const stateBefore = store.snapshot();
    assert.ok(stateBefore !== null);
    assert.deepEqual(stateBefore.clock, ts(T0, 1));
    assert.equal(stateBefore.nextSeq, 2);

    // A batch twice that size can only complete half at T0; it parks for the
    // wall to move. Cancel the parked group and verify the durable state is
    // still exactly the value held before the batch was initiated.
    const controller = new AbortController();
    const waitingBatch = first.issuer.issueLocalBatch(4, { signal: controller.signal });
    await waitFor(() => gate.pendingSleepers === 1, 'batch waiting before restart');
    controller.abort();
    await failure(waitingBatch);
    assert.deepEqual(store.snapshot(), stateBefore, 'nothing durable from the cancelled group');
    assert.equal(first.issuer.isStopped, false);

    // Restart from the unchanged snapshot, then advance the clock.
    const reopenedClock = new ManualClock(T0 + 10);
    const reopened = await makeIssuer({
      clock: reopenedClock,
      store,
      gate,
      logicalBits: 2,
    });
    assert.deepEqual(reopened.issuer.lastTimestamp, ts(T0, 1));
    assert.equal(reopened.issuer.nextSeq, 2);

    const next = await reopened.issuer.issueLocal();
    assert.deepEqual(next.timestamp, ts(T0 + 10, 0), 'single issuance continues post-restart');
    assert.equal(next.seq, 2);

    // And batching still works after recovery, strictly above prior values.
    const more = await reopened.issuer.issueLocalBatch(3);
    assert.deepEqual(
      more.map((r) => r.timestamp),
      [ts(T0 + 10, 1), ts(T0 + 10, 2), ts(T0 + 10, 3)],
    );
    const finalState = store.snapshot();
    assert.ok(finalState !== null);
    assertCausalJournal(finalState, 2);
    assertNoDuplicateTimestamps(finalState.records);
    assert.equal(finalState.records.length, 6);
  });

  it('exposes no partial batch result when the durable write fails', async () => {
    const clock = new ManualClock(T0);
    let writes = 0;
    let failNext = true;
    const store = new MemoryClockStore(null, {
      onWrite: () => {
        writes += 1;
        if (failNext) throw new Error('batch disk on fire');
      },
    });
    const { issuer } = await makeIssuer({ clock, store, logicalBits: 4 });

    const error = await failure(issuer.issueLocalBatch(5));
    assert.ok(error instanceof ClockWriteError);
    assert.equal(errorCode(error), 'CLOCK_WRITE_FAILED');
    assert.equal(writes, 1, 'the group attempted exactly one write');

    // Nothing landed and the issuer is poisoned.
    assert.equal(store.snapshot(), null);
    assert.ok(issuer.isStopped);
    const later = await failure(issuer.issueLocal());
    assert.ok(later instanceof IssuerStoppedError);

    // The store recovers (a failed write leaves the previous snapshot, here
    // empty). Reopening resumes safely from an empty clock.
    failNext = false;
    const reopenedClock = new ManualClock(T0 + 3);
    const reopened = await makeIssuer({
      clock: reopenedClock,
      store,
      logicalBits: 4,
    });
    const recovered = await reopened.issuer.issueLocalBatch(2);
    assert.deepEqual(
      recovered.map((r) => r.timestamp),
      [ts(T0 + 3, 0), ts(T0 + 3, 1)],
    );
    assert.equal(writes, 2, 'the recovered batch is the first successful write');
  });

  it('interleaves batches and singles with one serial ordering', async () => {
    const clock = new ManualClock(T0);
    const { issuer, store } = await makeIssuer({ clock, logicalBits: 3 });
    const all: Array<{ seq: number; timestamp: Timestamp }> = [];

    const first = await issuer.issueLocalBatch(3);
    all.push(...first);
    const concurrent = [
      issuer.issueLocalBatch(2).then((r) => all.push(...r)),
      issuer.issueLocal().then((r) => all.push(r)),
      issuer.issueLocalBatch(1).then((r) => all.push(...r)),
    ];
    clock.set(T0 + 1);
    await Promise.all(concurrent);

    const state = store.snapshot()!;
    assert.equal(state.records.length, 7);
    assertCausalJournal(state, 3);
    assertNoDuplicateTimestamps(state.records);
    assert.deepEqual(
      state.records.map((r) => r.seq),
      [0, 1, 2, 3, 4, 5, 6],
    );
    // Every result was delivered in global seq order.
    assert.deepEqual(
      all.map((r) => r.seq),
      [0, 1, 2, 3, 4, 5, 6],
    );
  });

  it('rejects degenerate batch sizes without taking a queue slot', async () => {
    const { issuer, store } = await makeIssuer({ logicalBits: 4 });
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      const error = await failure(issuer.issueLocalBatch(bad));
      assert.ok(error instanceof InvalidPolicyError, `expected rejection for ${String(bad)}`);
      assert.equal(errorCode(error), 'INVALID_POLICY');
    }
    assert.equal(issuer.pendingCount, 0);
    assert.equal(store.snapshot(), null);

    // A size of one behaves like a normal single local issuance.
    const single = await issuer.issueLocalBatch(1);
    assert.equal(single.length, 1);
    assert.deepEqual(single[0]!.timestamp, ts(T0, 0));
  });

  it('keeps a batch whose snapshot is already being written when cancelled', async () => {
    const clock = new ManualClock(T0);
    const store = new MemoryClockStore();
    let releaseWrite!: () => void;
    let gated = false;
    const original = store.write.bind(store);
    const gate = new SleepGate();
    store.write = async (snapshot) => {
      if (!gated) {
        gated = true;
        await new Promise<void>((resolve) => {
          releaseWrite = resolve;
        });
      }
      await original(snapshot);
    };

    const { issuer } = await makeIssuer({ clock, store, gate, logicalBits: 4 });
    const controller = new AbortController();
    const pending = issuer.issueLocalBatch(3, { signal: controller.signal });
    await waitFor(() => typeof releaseWrite === 'function', 'batch persistence to begin');
    controller.abort();
    await flush();
    assert.equal(issuer.pendingCount, 1, 'the in-flight batch cannot be withdrawn');

    releaseWrite();
    const results = await pending;
    assert.equal(results.length, 3);
    assert.ok(
      results.every((r) => r.cancelledDuringPersistence),
      'every member records that the caller aborted while the write was in flight',
    );
    assert.deepEqual(store.snapshot()?.clock, ts(T0, 2));

    const next = await issuer.issueLocal();
    assert.ok(compareTimestamps(next.timestamp, results[2]!.timestamp) > 0);
  });

  it('crosses several saturation points within one group and records each lift', async () => {
    const clock = new ManualClock(T0);
    const gate = new SleepGate();
    const { log, hooks } = makeHookLog();
    const store = new MemoryClockStore();
    const issuer = await HlcIssuer.open({
      store,
      policy: { logicalBits: 1, maxRemoteLeadMs: 200 }, // capacity 2 per physical
      wallClock: clock.now,
      sleep: gate.sleep,
      pollIntervalMs: 1,
      hooks,
    });

    // Six values with a 1-bit counter span three physical values, so the group
    // parks twice while the wall clock catches up — still a single slot/write.
    const pending = issuer.issueLocalBatch(6);
    await waitFor(() => gate.pendingSleepers === 1, 'first batch wait');
    clock.set(T0 + 1);
    gate.releaseAll();
    await waitFor(() => gate.pendingSleepers === 1, 'second batch wait');
    clock.set(T0 + 2);
    gate.releaseAll();
    const results = await pending;

    assert.deepEqual(
      results.map((r) => r.timestamp),
      [
        ts(T0, 0),
        ts(T0, 1),
        ts(T0 + 1, 0),
        ts(T0 + 1, 1),
        ts(T0 + 2, 0),
        ts(T0 + 2, 1),
      ],
    );
    assert.equal(store.writes.length, 1, 'the whole group is one durable write');
    const lifting = results.filter((r) => r.overflowWait !== null);
    assert.deepEqual(
      lifting.map((r) => r.seq),
      [2, 4],
      'the first member after each lift carries the wait record',
    );
    assert.equal(lifting[0]!.overflowWait?.atPhysical, T0);
    assert.equal(lifting[1]!.overflowWait?.atPhysical, T0 + 1);
    assert.ok(
      log.ends.filter((entry) => entry.outcome === 'resolved').length >= 2,
      'every parked wait reports a resolved end',
    );
    assert.deepEqual(
      log.commits,
      [0, 1, 2, 3, 4, 5],
      'onCommit fires once per member after the single write',
    );
    const state = store.snapshot();
    assert.ok(state !== null);
    assertCausalJournal(state, 1);
    assertNoDuplicateTimestamps(state.records);
  });

  it('rejects an already-aborted or post-close batch without touching state', async () => {
    const { issuer, store } = await makeIssuer({ logicalBits: 4 });
    const aborted = await failure(
      issuer.issueLocalBatch(3, { signal: AbortSignal.abort() }),
    );
    assert.ok(aborted instanceof IssuanceCancelledError);
    assert.equal(issuer.pendingCount, 0);

    await issuer.close();
    const stopped = await failure(issuer.issueLocalBatch(2));
    assert.ok(stopped instanceof IssuerStoppedError);
    assert.equal(store.snapshot(), null);
  });

  it('rejects a batch enqueued after close and abandons an active one', async () => {
    const clock = new ManualClock(T0);
    const gate = new SleepGate();
    const { issuer, store } = await makeIssuer({ clock, gate, logicalBits: 2 });
    await issuer.issueLocalBatch(4); // saturate T0

    const active = issuer.issueLocalBatch(3);
    await waitFor(() => gate.pendingSleepers === 1, 'active batch parked');
    const closed = issuer.close();
    const error = await failure(active);
    assert.ok(error instanceof IssuerStoppedError);
    await closed;

    const after = await failure(issuer.issueLocalBatch(2));
    assert.ok(after instanceof IssuerStoppedError);
    const snapshot: PersistedState | null = store.snapshot();
    assert.equal(snapshot?.records.length, 4, 'the abandoned batch wrote nothing');
    assert.deepEqual(snapshot?.clock, ts(T0, 3));
  });
});
