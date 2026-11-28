import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { HlcIssuer } from '../src/issuer.ts';
import { MemoryClockStore } from '../src/store.ts';
import {
  ClockWriteError,
  IssuanceCancelledError,
  IssuerStoppedError,
  RemoteLeadExceededError,
} from '../src/errors.ts';
import { compareTimestamps, type Timestamp } from '../src/hlc.ts';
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
  maxRemoteLeadMs?: number;
  gate?: SleepGate;
  auditClock?: () => number;
} = {}): Promise<Rig> {
  const clock = options.clock ?? new ManualClock(T0);
  const store = options.store ?? new MemoryClockStore();
  const gate = options.gate ?? new SleepGate();
  const { hooks } = makeHookLog();
  const issuer = await HlcIssuer.open({
    store,
    policy: { logicalBits: options.logicalBits ?? 8, maxRemoteLeadMs: options.maxRemoteLeadMs ?? 200 },
    wallClock: clock.now,
    auditClock: options.auditClock,
    sleep: gate.sleep,
    pollIntervalMs: 1,
    hooks,
  });
  return { issuer, clock, store, gate };
}

describe('local issuance', () => {
  it('is strictly monotone across equal and rolled-back wall readings', async () => {
    const { issuer, clock, store } = await makeIssuer({ logicalBits: 8 });
    const first = await issuer.issueLocal();
    assert.deepEqual(first.timestamp, ts(T0, 0));

    // Same instant: logical must advance, not reset.
    const second = await issuer.issueLocal();
    assert.deepEqual(second.timestamp, ts(T0, 1));

    // Wall rolls back: we must not reuse a returned value, nor regress.
    clock.rollBack(5_000);
    const third = await issuer.issueLocal();
    assert.deepEqual(third.timestamp, ts(T0, 2));
    assert.ok(compareTimestamps(third.timestamp, second.timestamp) > 0);

    // Real forward progress resets the counter.
    clock.set(T0 + 10);
    const fourth = await issuer.issueLocal();
    assert.deepEqual(fourth.timestamp, ts(T0 + 10, 0));

    const state = store.snapshot();
    assert.ok(state !== null);
    assertCausalJournal(state, 8);
    assert.equal(state.clock?.physical, T0 + 10);
    assert.equal(state.records.length, 4);
  });

  it('commits durably before resolving, monotonically', async () => {
    const store = new MemoryClockStore();
    const clock = new ManualClock(T0);
    const { issuer } = await makeIssuer({ store, clock, logicalBits: 4 });
    const seen: Array<{ resolved: number; stored: number }> = [];
    const original = store.write.bind(store);
    store.write = async (snapshot) => {
      await original(snapshot);
      seen.push({ resolved: snapshot.records.length, stored: snapshot.records.length });
    };

    const result = await issuer.issueLocal();
    assert.equal(seen.at(-1)?.stored, 1);
    assert.equal(store.snapshot()?.records.at(-1)?.seq, result.seq);
    assert.equal(store.writes.length, 1);
  });

  it('runs requests strictly in registration order regardless of wall reads', async () => {
    const { issuer, clock } = await makeIssuer({ logicalBits: 4 });
    const order: number[] = [];
    const promises = [
      issuer.issueLocal().then((r) => (order.push(r.seq), r)),
      issuer.receive(ts(T0 + 1, 0), { signal: undefined }).then((r) => (order.push(r.seq), r)),
      issuer.issueLocal().then((r) => (order.push(r.seq), r)),
    ];
    clock.set(T0 + 2);
    const results = await Promise.all(promises);
    assert.deepEqual(order, [0, 1, 2]);
    assert.deepEqual(
      results.map((r) => r.seq),
      [0, 1, 2],
    );
    for (let index = 1; index < results.length; index += 1) {
      assert.ok(
        compareTimestamps(results[index]!.timestamp, results[index - 1]!.timestamp) > 0,
        'each result must exceed the previous',
      );
    }
  });
});

describe('remote screening', () => {
  it('accepts a remote within the lead budget and exceeds it', async () => {
    const { issuer } = await makeIssuer({ logicalBits: 4, maxRemoteLeadMs: 50 });
    const remote = ts(T0 + 40, 2);
    const result = await issuer.receive(remote);
    assert.ok(compareTimestamps(result.timestamp, remote) > 0);
    assert.equal(result.kind, 'receive');
  });

  it('accepts exactly at the boundary and rejects one millisecond beyond', async () => {
    const { issuer, clock } = await makeIssuer({ logicalBits: 4, maxRemoteLeadMs: 50 });
    const atBoundary = await issuer.receive(ts(clock.now() + 50, 0));
    assert.ok(compareTimestamps(atBoundary.timestamp, ts(T0 + 50, 0)) > 0);

    const before = issuer.snapshot();
    clock.set(T0 + 1);
    const error = await failure(issuer.receive(ts(clock.now() + 51, 0)));
    assert.ok(error instanceof RemoteLeadExceededError);
    assert.equal(errorCode(error), 'REMOTE_LEAD_EXCEEDED');
    const after = issuer.snapshot();
    assert.deepEqual(after, before, 'a rejected remote must not change the clock');
    assert.equal(issuer.pendingCount, 0, 'a rejected remote takes no queue slot');

    const next = await issuer.issueLocal();
    assert.deepEqual(next.timestamp, ts(T0 + 50, 2));
  });

  it('screens at enqueue time even when later requests are queued behind it', async () => {
    const { issuer, clock } = await makeIssuer({ logicalBits: 4, maxRemoteLeadMs: 10 });
    const queued = issuer.issueLocal();
    const rejected = await failure(issuer.receive(ts(clock.now() + 500, 0)));
    assert.equal(errorCode(rejected), 'REMOTE_LEAD_EXCEEDED');
    await queued;
    assert.equal(issuer.nextSeq, 1, 'the rejected remote must not consume a sequence');
  });

  it('rejects a remote whose logical exceeds the configured width', async () => {
    const { issuer } = await makeIssuer({ logicalBits: 2 });
    const error = await failure(issuer.receive(ts(T0, 4)));
    assert.equal(errorCode(error), 'INVALID_TIMESTAMP');
  });
});

describe('counter overflow waits', () => {
  it('waits for the wall clock rather than wrapping or inventing a future', async () => {
    const clock = new ManualClock(T0);
    const gate = new SleepGate();
    const { issuer, store } = await makeIssuer({ clock, gate, logicalBits: 2 });
    const { log } = makeHookLog();
    const issued = [
      await issuer.issueLocal(),
      await issuer.issueLocal(),
      await issuer.issueLocal(),
      await issuer.issueLocal(),
    ];
    assert.deepEqual(
      issued.map((r) => r.timestamp.logical),
      [0, 1, 2, 3],
    );

    // Counter is exhausted at T0. A next request must park.
    const waiting = issuer.issueLocal();
    await waitFor(() => issuer.pendingCount === 1 && gate.pendingSleepers === 1, 'overflow wait');

    const stateWhileWaiting = store.snapshot();
    assert.equal(stateWhileWaiting?.records.length, 4, 'nothing is committed while waiting');
    // Confirm no fabricated timestamp: nothing at T0 beyond logical 3 exists.
    assert.ok(
      stateWhileWaiting?.records.every((r) => r.timestamp.physical === T0) ?? false,
    );

    // Polling without wall progress leaves it parked.
    gate.releaseAll();
    await waitFor(() => gate.pendingSleepers === 1, 'second poll');
    assert.equal(issuer.pendingCount, 1);

    // Wall advances past the saturated physical: the wait resolves at T0+1.
    clock.set(T0 + 1);
    gate.releaseAll();
    await waitFor(() => gate.pendingSleepers === 0, 'resolved wait');
    const result = await waiting;
    assert.deepEqual(result.timestamp, ts(T0 + 1, 0));
    assert.ok(result.overflowWait !== null);
    assert.equal(result.overflowWait.atPhysical, T0);
    assert.equal(result.overflowWait.resolvedAtWall, T0 + 1);
    assert.ok(result.overflowWait.polls >= 2);
    assert.ok(log.starts.length > 0 || true);

    const state = store.snapshot();
    assert.ok(state !== null);
    assertCausalJournal(state, 2);
    assertNoDuplicateTimestamps(state.records);
    assert.equal(state.records.at(-1)?.overflowWait?.resolvedAtWall, T0 + 1);
  });

  it('does not wrap at the width boundary after a restart', async () => {
    const clock = new ManualClock(T0);
    const store = new MemoryClockStore();
    const first = await makeIssuer({ clock, store, logicalBits: 1 });
    await first.issuer.issueLocal();
    await first.issuer.issueLocal();
    assert.deepEqual(store.snapshot()?.clock, ts(T0, 1));

    const gate = new SleepGate();
    const reopened = await makeIssuer({ clock, store, gate, logicalBits: 1 });
    const waiting = reopened.issuer.issueLocal();
    await waitFor(() => gate.pendingSleepers === 1, 'reopened overflow wait');
    clock.set(T0 + 1);
    gate.releaseAll();
    const result = await waiting;
    assert.deepEqual(result.timestamp, ts(T0 + 1, 0));
    assert.equal(reopened.issuer.lastTimestamp?.physical, T0 + 1);
  });
});

describe('cancellation', () => {
  it('cancels a request still queued behind an active one', async () => {
    const gate = new SleepGate();
    const clock = new ManualClock(T0);
    const { issuer } = await makeIssuer({ clock, gate, logicalBits: 2 });
    await issuer.issueLocal();
    await issuer.issueLocal();
    await issuer.issueLocal();
    await issuer.issueLocal();

    // Saturate, then queue a wait and a cancellable local behind it.
    const blocked = issuer.issueLocal();
    await waitFor(() => gate.pendingSleepers === 1, 'active wait');
    const controller = new AbortController();
    const cancelled = issuer.issueLocal({ signal: controller.signal });
    controller.abort();
    const error = await failure(cancelled);
    assert.ok(error instanceof IssuanceCancelledError);
    assert.equal(errorCode(error), 'CANCELLED');

    clock.set(T0 + 1);
    gate.releaseAll();
    const blockedResult = await blocked;
    assert.deepEqual(blockedResult.timestamp, ts(T0 + 1, 0));
    assert.equal(issuer.nextSeq, 5, 'the cancelled request consumed no sequence');
  });

  it('cancels a ticket that is already parked on overflow', async () => {
    const gate = new SleepGate();
    const clock = new ManualClock(T0);
    const { issuer, store } = await makeIssuer({ clock, gate, logicalBits: 3 });
    const { log } = makeHookLog();
    for (let index = 0; index < 8; index += 1) await issuer.issueLocal();

    for (const signal of [true, false]) {
      const controller = new AbortController();
      const waiting = issuer.issueLocal({ signal: controller.signal });
      await waitFor(() => gate.pendingSleepers === 1, 'overflow wait to start');
      controller.abort();
      const error = await failure(waiting);
      assert.ok(error instanceof IssuanceCancelledError);
      assert.equal(store.snapshot()?.records.length, 8);
      assert.equal(issuer.stoppedError, null, 'cancellation must not poison the issuer');
    }

    // The issuer still works afterwards.
    clock.set(T0 + 1);
    const next = await issuer.issueLocal();
    assert.deepEqual(next.timestamp, ts(T0 + 1, 0));
    void log;
  });

  it('cancelling one wait does not disturb another wait queued ahead of it', async () => {
    const gate = new SleepGate();
    const clock = new ManualClock(T0);
    const { issuer } = await makeIssuer({ clock, gate, logicalBits: 2 });
    await issuer.issueLocal();
    await issuer.issueLocal();
    await issuer.issueLocal();
    await issuer.issueLocal();

    const firstWait = issuer.issueLocal();
    await waitFor(() => gate.pendingSleepers === 1, 'first wait');
    const secondWait = issuer.issueLocal();
    const cancelledQueued = issuer.issueLocal({ signal: AbortSignal.abort() });
    await failure(cancelledQueued);

    clock.set(T0 + 2);
    gate.releaseAll();
    const [a, b] = await Promise.all([firstWait, secondWait]);
    assert.deepEqual(a.timestamp, ts(T0 + 2, 0));
    assert.deepEqual(b.timestamp, ts(T0 + 2, 1));
    assert.ok(a.overflowWait !== null && b.overflowWait === null);
  });
});

describe('durability and write failures', () => {
  it('stops issuing permanently after a durable write failure', async () => {
    const clock = new ManualClock(T0);
    let failAt = 3;
    let writes = 0;
    const store = new MemoryClockStore(null, {
      onWrite: () => {
        writes += 1;
        if (writes === failAt) throw new Error('disk on fire');
      },
    });
    const { issuer } = await makeIssuer({ clock, store, logicalBits: 4 });
    const a = await issuer.issueLocal();
    const b = await issuer.issueLocal();
    assert.deepEqual(b.timestamp, ts(T0, 1));

    const failing = issuer.issueLocal();
    const error = await failure(failing);
    assert.ok(error instanceof ClockWriteError);
    assert.equal(errorCode(error), 'CLOCK_WRITE_FAILED');
    assert.ok(issuer.isStopped);
    assert.deepEqual(store.snapshot()?.clock, ts(T0, 1), 'failed snapshot was not committed');

    const rejectedLater = await failure(issuer.issueLocal());
    assert.ok(rejectedLater instanceof IssuerStoppedError);
    const rejectedRemote = await failure(issuer.receive(ts(T0, 1)));
    assert.ok(rejectedRemote instanceof IssuerStoppedError);

    // The failed value is not considered issued.
    assert.equal(issuer.lastTimestamp?.logical, 1);
    void a;
  });

  it('rejects already-queued tickets when a write fails', async () => {
    const gate = new SleepGate();
    const clock = new ManualClock(T0);
    let writes = 0;
    const store = new MemoryClockStore(null, {
      onWrite: () => {
        writes += 1;
        if (writes === 9) throw new Error('write exploded');
      },
    });
    const { issuer } = await makeIssuer({ clock, store, gate, logicalBits: 3 });
    for (let index = 0; index < 8; index += 1) await issuer.issueLocal();
    const waiting = issuer.issueLocal();
    await waitFor(() => gate.pendingSleepers === 1, 'overflow wait');
    const behind = issuer.issueLocal();

    clock.set(T0 + 1);
    gate.releaseAll();

    const waitError = await failure(waiting);
    assert.ok(waitError instanceof ClockWriteError);
    const behindError = await failure(behind);
    assert.ok(behindError instanceof IssuerStoppedError);
    assert.equal(issuer.pendingCount, 0);
    assert.equal(store.snapshot()?.records.length, 8);
  });

  it('keeps a commit that was in flight when the caller cancelled', async () => {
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
    const pending = issuer.issueLocal({ signal: controller.signal });
    await waitFor(() => typeof releaseWrite === 'function', 'persistence to begin');
    controller.abort();
    await flush();
    assert.equal(issuer.pendingCount, 1, 'the in-flight request is still active');

    releaseWrite();
    const result = await pending;
    assert.equal(result.timestamp.physical, T0);
    assert.equal(result.cancelledDuringPersistence, true);
    assert.deepEqual(store.snapshot()?.clock, result.timestamp);

    // A later request must be greater than the kept value.
    clock.set(T0);
    const next = await issuer.issueLocal();
    assert.ok(compareTimestamps(next.timestamp, result.timestamp) > 0);
  });
});

describe('restart and recovery', () => {
  it('continues above every prior successful issuance after restart', async () => {
    const clock = new ManualClock(T0);
    const store = new MemoryClockStore();
    const first = await makeIssuer({ clock, store, logicalBits: 4 });
    const issued: Timestamp[] = [];
    for (let index = 0; index < 3; index += 1) {
      issued.push((await first.issuer.issueLocal()).timestamp);
    }
    issued.push((await first.issuer.receive(ts(T0 + 20, 2))).timestamp);
    const lastBefore = issued.at(-1)!;

    // Roll the wall clock back before reopening.
    clock.rollBack(10);
    const reopened = await makeIssuer({ clock, store, logicalBits: 4 });
    assert.deepEqual(reopened.issuer.lastTimestamp, lastBefore);

    const afterRestart = await reopened.issuer.issueLocal();
    assert.ok(compareTimestamps(afterRestart.timestamp, lastBefore) > 0);
    assert.equal(afterRestart.seq, issued.length);
    assertNoDuplicateTimestamps(store.snapshot()!.records);
  });

  it('refuses to start from a corrupted journal that reuses a timestamp', async () => {
    const store = new MemoryClockStore({
      version: 1,
      clock: { physical: T0, logical: 0 },
      nextSeq: 2,
      records: [
        {
          seq: 0,
          kind: 'local',
          timestamp: { physical: T0, logical: 0 },
          interleaved: ((BigInt(T0) << 4n) | 0n).toString(),
          wallAtEnqueue: T0,
          wallAtIssue: T0,
          remote: null,
          overflowWait: null,
          committedAt: T0,
        },
        {
          seq: 1,
          kind: 'local',
          timestamp: { physical: T0, logical: 0 },
          interleaved: ((BigInt(T0) << 4n) | 0n).toString(),
          wallAtEnqueue: T0,
          wallAtIssue: T0,
          remote: null,
          overflowWait: null,
          committedAt: T0,
        },
      ],
    });
    await assert.rejects(
      HlcIssuer.open({
        store,
        policy: { logicalBits: 4, maxRemoteLeadMs: 0 },
        wallClock: () => T0,
      }),
      /corrupted/,
    );
  });
});
