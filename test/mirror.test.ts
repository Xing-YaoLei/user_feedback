/**
 * Behavioural tests for the request mirror module.
 *
 * Scenario coverage:
 *  1. Normal mirroring: same bytes, same order, complete status.
 *  2. Slow mirror: primary read is never paused, lag truncates it.
 *  3. Preparation that resolves after the first chunk: mirror abandoned.
 *  4. Mirror failure / timeout / cleanup: primary response unchanged.
 *  5. Primary cancellation notifies both sides.
 *  6. Primary response is returned without waiting for the mirror.
 *  7. Concurrency counts unexited adapters; cancellation holds the slot.
 *  8. Status distinguishes not-started / complete / truncated / still-cleaning.
 *  9. An early mirror success header is not completion.
 * 10. Late prepared results still release their resources.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  MirrorCancelledError,
  RequestAbortedError,
  createRequestMirror,
  type MirrorStatus,
} from '../src/index.ts';
import { createMirror, createPrimary, createSource, deferred, sleep } from './harness.ts';

const BODY = ['alpha-', 'beta-', 'gamma-', 'delta'];

function bodyText(): string {
  return BODY.join('');
}

async function request(body: readonly string[], signal?: AbortSignal) {
  return {
    headers: { 'content-type': 'text/plain' },
    read: createSource(body).read,
    signal,
  };
}

// ---------------------------------------------------------------------------
// 1. Normal mirroring
// ---------------------------------------------------------------------------

describe('normal mirroring', () => {
  it('forwards identical bytes in identical order and completes', async () => {
    const primary = createPrimary();
    const mirror = createMirror();
    const engine = createRequestMirror(primary.adapter, mirror.adapter, {
      mirrorTimeoutMs: 500,
    });

    const result = await engine.forward(await request(BODY));
    const status = await result.waitForMirror();

    assert.equal(result.response.status, 200);
    assert.equal(primary.text(), bodyText(), 'primary saw the full body');
    assert.equal(primary.record.endCalled, true);
    assert.deepEqual(mirror.record.chunkTexts, BODY, 'mirror saw the same chunks in order');
    assert.equal(mirror.record.inputEnded, true);

    assert.equal(status.state, 'complete');
    assert.equal(status.outcome, 'complete');
    assert.equal(status.allInputDelivered, true);
    assert.equal(status.allBytesForwarded, true);
    assert.equal(status.endDelivered, true);
    assert.equal(status.forwardedBytes, bodyText().length);
    assert.equal(status.totalInputBytes, bodyText().length);
    assert.equal(status.bufferedBytes, 0);
    assert.equal(status.exitObserved, true);
    assert.equal(status.cleanupPending, false);
    assert.equal(status.mirrorStatusCode, 202);

    await engine.dispose();
  });

  it('works with no mirror adapter at all', async () => {
    const primary = createPrimary();
    const engine = createRequestMirror(primary.adapter, null);
    const result = await engine.forward(await request(BODY));
    assert.equal(result.response.status, 200);
    assert.equal(result.mirror.state, 'not-started');
    assert.equal(result.mirror.stopReason?.kind, 'no-adapter');
    assert.equal(primary.text(), bodyText());
    await engine.dispose();
  });

  it('reads a one-shot stream exactly once', async () => {
    const primary = createPrimary();
    const mirror = createMirror();
    const engine = createRequestMirror(primary.adapter, mirror.adapter, {
      mirrorTimeoutMs: 500,
    });
    let consumed = 0;
    const result = await engine.forward({
      read: () =>
        (async function* () {
          consumed += 1;
          yield new TextEncoder().encode('only-once');
        })(),
    });
    assert.equal(result.response.status, 200);
    assert.equal(consumed, 1);
    assert.equal(primary.text(), 'only-once');
    await result.waitForMirror();
    assert.equal(mirror.text(), 'only-once');
    await engine.dispose();
  });

  it('mirrors an empty body as a complete, empty transfer', async () => {
    const primary = createPrimary();
    const mirror = createMirror();
    const engine = createRequestMirror(primary.adapter, mirror.adapter, {
      mirrorTimeoutMs: 500,
    });
    const result = await engine.forward({ headers: {} });
    assert.equal(result.response.status, 200);
    const status = await result.waitForMirror();
    assert.equal(status.forwardedBytes, 0);
    assert.equal(status.totalInputBytes, 0);
    assert.equal(status.endDelivered, true);
    assert.equal(status.state, 'complete');
    await engine.dispose();
  });
});

// ---------------------------------------------------------------------------
// 2. Slow mirror / lag
// ---------------------------------------------------------------------------

describe('slow mirror and backpressure', () => {
  it('does not pause the primary read for a slow mirror, and truncates on lag', async () => {
    const primary = createPrimary({ writeDelayMs: 2 });
    const mirror = createMirror({ consumeDelayMs: 50 });
    const engine = createRequestMirror(primary.adapter, mirror.adapter, {
      maxLagBytes: 10,
      mirrorTimeoutMs: 1000,
    });

    const started = Date.now();
    const result = await engine.forward(await request(BODY));
    const primaryElapsed = Date.now() - started;

    // The whole body is delivered on the primary side before the mirror can
    // possibly have consumed it (4 chunks * 50ms = 200ms of consumer delay).
    assert.equal(primary.text(), bodyText());
    assert.ok(
      primaryElapsed < 150,
      `primary should not wait for the mirror (took ${primaryElapsed}ms)`,
    );

    const status = await result.waitForMirror();
    assert.equal(status.state, 'truncated');
    assert.equal(status.truncated, true);
    assert.equal(status.stopReason?.kind, 'lag');
    assert.ok(status.forwardedBytes < status.totalInputBytes);
    assert.equal(status.allInputDelivered, false);
    assert.equal(primary.text(), bodyText(), 'primary path unaffected');

    await engine.dispose();
  });

  it('keeps the primary bytes identical to a no-mirror run under a slow mirror', async () => {
    const plainPrimary = createPrimary({ writeDelayMs: 1 });
    const plainEngine = createRequestMirror(plainPrimary.adapter, null);
    await plainEngine.forward(await request(BODY));
    await plainEngine.dispose();

    const mirroredPrimary = createPrimary({ writeDelayMs: 1 });
    const slowMirror = createMirror({ consumeDelayMs: 5 });
    const mirroredEngine = createRequestMirror(mirroredPrimary.adapter, slowMirror.adapter, {
      maxLagBytes: 64 * 1024,
      mirrorTimeoutMs: 1000,
    });
    await mirroredEngine.forward(await request(BODY));
    await mirroredEngine.dispose();

    assert.deepEqual(
      mirroredPrimary.record.texts,
      plainPrimary.record.texts,
      'the primary byte trace is unchanged by the mirror',
    );
    assert.equal(mirroredPrimary.record.writeCount, plainPrimary.record.writeCount);
  });

  it('reports the buffered high-water mark when lag truncates', async () => {    const primary = createPrimary();
    const gate = deferred<void>();
    const mirror = createMirror({ consumeGate: gate });
    const engine = createRequestMirror(primary.adapter, mirror.adapter, {
      maxLagBytes: 5,
      mirrorTimeoutMs: 500,
    });

    const result = await engine.forward(await request(['1234', '5678']));
    const status = await result.waitForMirror();
    assert.equal(status.state, 'truncated');
    assert.equal(status.stopReason?.kind, 'lag');
    assert.ok(status.maxBufferedBytes > 5);
    assert.equal(primary.text(), '12345678');

    gate.resolve();
    await engine.dispose();
  });
});

// ---------------------------------------------------------------------------
// Trajectory comparison: primary progress never depends on mirror completion
// ---------------------------------------------------------------------------

describe('primary trajectory versus mirror completion', () => {
  /**
   * Runs the same request twice, once with a mirror that completes promptly and
   * once with a mirror that never exits, recording the primary write sequence
   * and the time each write completed. The trajectories must be identical.
   */
  async function primaryTrajectory() {
    const primary = createPrimary({ writeDelayMs: 2 });
    const exitGate = deferred<void>();
    const mirror = createMirror({ exitGate, closeBehaviour: 'ignores' });
    const engine = createRequestMirror(primary.adapter, mirror.adapter, {
      maxLagBytes: 64 * 1024,
      mirrorTimeoutMs: 60,
    });
    const started = Date.now();
    const result = await engine.forward(await request(BODY));
    const elapsed = Date.now() - started;
    const writes = primary.record.texts.slice();
    return { writes, elapsed, result, engine, exitGate };
  }

  it('has an identical primary byte trace with a healthy versus a stalled mirror', async () => {
    const healthy = await primaryTrajectory();
    healthy.exitGate.resolve();
    await healthy.result.waitForMirror();
    await healthy.engine.dispose();

    const stalled = await primaryTrajectory();

    assert.deepEqual(stalled.writes, healthy.writes, 'same chunks, same order');
    assert.equal(stalled.result.response.status, healthy.result.response.status);
    assert.equal(stalled.result.response.headers?.['x-primary'], 'yes');
    // The stalled mirror cannot be complete: its exit was never observed, so
    // completion was never established from input consumption alone.
    assert.notEqual(stalled.result.mirror.state, 'complete');
    assert.equal(stalled.result.mirror.outcome, null);
    const settled = await stalled.result.waitForMirror();
    assert.equal(settled.state, 'truncated');
    assert.equal(settled.stopReason?.kind, 'timeout');
    assert.equal(settled.exitObserved, false);
    assert.ok(
      stalled.elapsed <= healthy.elapsed + 40,
      `stalled mirror did not slow the primary (${stalled.elapsed}ms vs ${healthy.elapsed}ms)`,
    );

    stalled.exitGate.resolve();
    await stalled.engine.dispose();
  });

  it('returns the primary response before the mirror has even prepared', async () => {
    const primary = createPrimary();
    const prepareGate = deferred<void>();
    const mirror = createMirror({ prepareGate });
    const engine = createRequestMirror(primary.adapter, mirror.adapter, {
      mirrorTimeoutMs: 500,
    });
    const started = Date.now();
    const result = await engine.forward(await request(BODY));
    assert.ok(Date.now() - started < 100, 'primary call did not wait for preparation');
    assert.equal(primary.text(), bodyText());
    assert.equal(result.mirror.started, false);

    prepareGate.resolve();
    const settled = await result.waitForMirror();
    assert.equal(settled.started, false);
    assert.equal(settled.abandoned, true);
    assert.equal(mirror.record.bytes, 0, 'no byte was forwarded to the late mirror');
    await engine.dispose();
  });
});

// ---------------------------------------------------------------------------
// 3. Late preparation
// ---------------------------------------------------------------------------

describe('late mirror preparation', () => {
  it('abandons a mirror whose preparation misses the first chunk', async () => {
    const primary = createPrimary();
    const prepareGate = deferred<void>();
    const mirror = createMirror({ prepareGate });
    const engine = createRequestMirror(primary.adapter, mirror.adapter, {
      mirrorTimeoutMs: 1000,
    });

    const started = Date.now();
    const result = await engine.forward(await request(BODY));
    assert.ok(Date.now() - started < 300, 'primary is not blocked by preparation');
    assert.equal(primary.text(), bodyText());

    const status = result.mirror;
    assert.equal(status.started, false);
    assert.equal(status.state, 'not-started');
    assert.equal(status.abandoned, true);
    assert.equal(status.stopReason?.kind, 'abandoned-before-start');
    assert.equal(status.forwardedBytes, 0);
    assert.equal(status.cleanupPending, true, 'the pending send still holds the slot');

    // Resolve the late preparation. The adapter must still be closed and its
    // slot released.
    prepareGate.resolve();
    const settled = await result.waitForMirror();
    assert.equal(settled.abandoned, true);
    assert.equal(settled.mirrorStatusCode, 202);
    assert.ok(mirror.record.closeCount >= 1, 'late mirror resources are reclaimed');
    assert.equal(engine.activeMirrorCount(), 0, 'the slot is released after reclaim');

    await engine.dispose();
  });

  it('abandons a preparation that exceeds its time budget even with an empty body', async () => {
    const primary = createPrimary();
    const prepareGate = deferred<void>();
    const mirror = createMirror({ prepareGate });
    const engine = createRequestMirror(primary.adapter, mirror.adapter, {
      mirrorTimeoutMs: 40,
    });

    const result = await engine.forward({ headers: {} });
    const status = await result.waitForMirror();
    assert.equal(status.started, false);
    assert.equal(status.abandoned, true);
    assert.equal(status.stopReason?.kind, 'timeout');

    prepareGate.resolve();
    await sleep(20);
    await engine.dispose();
    assert.ok(mirror.record.closeCount >= 1, 'resources reclaimed even though body was empty');
  });
});

// ---------------------------------------------------------------------------
// 4. Mirror failures never change the primary response
// ---------------------------------------------------------------------------

describe('mirror failures are isolated', () => {
  it('ignores a preparation rejection', async () => {
    const primary = createPrimary({ status: 418 });
    const mirror = createMirror({ prepareError: new Error('mirror refused') });
    const engine = createRequestMirror(primary.adapter, mirror.adapter, {
      mirrorTimeoutMs: 500,
    });
    const result = await engine.forward(await request(BODY));
    assert.equal(result.response.status, 418);
    assert.equal(primary.text(), bodyText());
    const status = await result.waitForMirror();
    assert.equal(status.state, 'not-started');
    assert.equal(status.stopReason?.kind, 'prepare-failed');
    await engine.dispose();
  });

  it('ignores a mirror that exits with an error after accepting input', async () => {
    const primary = createPrimary();
    const mirror = createMirror({ exitDelayMs: 1, failAfterBytes: 6 });
    const engine = createRequestMirror(primary.adapter, mirror.adapter, {
      mirrorTimeoutMs: 500,
    });
    const result = await engine.forward(await request(BODY));
    const status = await result.waitForMirror();
    assert.equal(result.response.status, 200);
    assert.equal(primary.text(), bodyText());
    assert.equal(status.state, 'truncated');
    assert.equal(status.outcome, 'truncated');
    assert.ok(status.stopReason);
    await engine.dispose();
  });

  it('ignores a mirror close() that throws', async () => {
    const primary = createPrimary();
    const mirror = createMirror({ closeThrows: true, exitDelayMs: 20 });
    const engine = createRequestMirror(primary.adapter, mirror.adapter, {
      maxLagBytes: 3,
      mirrorTimeoutMs: 200,
    });
    const result = await engine.forward(await request(BODY));
    assert.equal(result.response.status, 200);
    assert.equal(primary.text(), bodyText());
    const status = await result.waitForMirror();
    assert.equal(status.state, 'truncated');
    await engine.dispose();
  });

  it('times out a mirror that never exits without touching the primary', async () => {
    const primary = createPrimary();
    const neverExit = deferred<void>();
    const mirror = createMirror({ exitGate: neverExit, closeBehaviour: 'ignores' });
    const engine = createRequestMirror(primary.adapter, mirror.adapter, {
      mirrorTimeoutMs: 40,
    });
    const started = Date.now();
    const result = await engine.forward(await request(BODY));
    assert.ok(Date.now() - started < 200);
    assert.equal(result.response.status, 200);
    assert.equal(primary.text(), bodyText());

    const status = await result.waitForMirror();
    assert.equal(status.state, 'truncated');
    assert.equal(status.stopReason?.kind, 'timeout');
    assert.equal(status.exitObserved, false, 'the adapter truly never exited');
    assert.equal(status.cleanupPending, true, 'the slot is still held by the adapter');

    neverExit.resolve();
    await engine.dispose();
  });
});

// ---------------------------------------------------------------------------
// 5. Primary cancellation
// ---------------------------------------------------------------------------

describe('primary cancellation', () => {
  it('aborts both sides and rejects the caller', async () => {
    const primary = createPrimary({ writeGate: deferred<void>() });
    const mirror = createMirror({ exitDelayMs: 5 });
    const engine = createRequestMirror(primary.adapter, mirror.adapter, {
      mirrorTimeoutMs: 500,
    });
    const caller = new AbortController();
    const source = createSource(BODY);

    const pending = engine.forward({
      headers: {},
      read: source.read,
      signal: caller.signal,
    });
    await sleep(10);
    caller.abort();

    await assert.rejects(pending, RequestAbortedError);
    assert.equal(primary.record.signals[0]?.aborted, true, 'primary signal aborted');

    const status = await waitForStatus(engine);
    assert.equal(status.started, true);
    assert.equal(status.state, 'truncated');
    assert.equal(status.stopReason?.kind, 'primary-cancelled');
    assert.ok(
      mirror.record.requests[0]?.signal.aborted,
      'the mirror signal is aborted as well',
    );

    await engine.dispose();
  });

  it('notifies the mirror when the primary body fails mid-stream', async () => {
    const primary = createPrimary({ failOnWrite: 2 });
    const mirror = createMirror({ exitDelayMs: 5 });
    const engine = createRequestMirror(primary.adapter, mirror.adapter, {
      mirrorTimeoutMs: 500,
    });

    await assert.rejects(engine.forward(await request(BODY)), /primary write 2 failed/);
    const status = await waitForStatus(engine);
    assert.equal(status.state, 'truncated');
    assert.equal(status.outcome, 'truncated');
    assert.ok(status.stopReason);
    assert.ok(mirror.record.requests[0]?.signal.aborted);
    await engine.dispose();
  });

  it('propagates an already-aborted caller signal immediately', async () => {
    const primary = createPrimary();
    const mirror = createMirror();
    const engine = createRequestMirror(primary.adapter, mirror.adapter);
    const caller = new AbortController();
    caller.abort();
    await assert.rejects(engine.forward(await request(BODY, caller.signal)), RequestAbortedError);
    assert.equal(primary.record.signals.length, 0, 'primary was never invoked');
    await engine.dispose();
  });
});

async function waitForStatus(engine: ReturnType<typeof createRequestMirror>): Promise<MirrorStatus> {
  for (let i = 0; i < 200; i += 1) {
    const status = engine.lastMirrorStatus();
    if (status && status.state !== 'still-cleaning') return status;
    await sleep(5);
  }
  const status = engine.lastMirrorStatus();
  assert.ok(status, 'expected a mirror status');
  return status;
}

// ---------------------------------------------------------------------------
// 6. Primary completion does not wait for mirror teardown
// ---------------------------------------------------------------------------

describe('primary completion is independent of mirror teardown', () => {
  it('returns the primary response while the mirror is still draining', async () => {
    const primary = createPrimary();
    const exitGate = deferred<void>();
    const mirror = createMirror({ exitGate, exitDelayMs: 0 });
    const engine = createRequestMirror(primary.adapter, mirror.adapter, {
      maxLagBytes: 64 * 1024,
      mirrorTimeoutMs: 400,
    });

    const started = Date.now();
    const result = await engine.forward(await request(['one', 'two', 'three', 'four']));
    const elapsed = Date.now() - started;

    assert.equal(result.response.status, 200);
    assert.ok(elapsed < 100, `primary returned before mirror teardown (${elapsed}ms)`);
    // The mirror is still alive because its exit gate has not opened.
    assert.equal(result.mirror.state, 'still-cleaning');
    assert.equal(result.mirror.cleanupPending, true);
    assert.equal(engine.activeMirrorCount(), 1);

    exitGate.resolve();
    const settled = await result.waitForMirror();
    assert.equal(settled.state, 'complete');
    assert.equal(engine.activeMirrorCount(), 0);
    await engine.dispose();
  });

  it('reports still-cleaning immediately after the primary response when the mirror lags', async () => {
    const primary = createPrimary();
    const mirror = createMirror({ consumeDelayMs: 30 });
    const engine = createRequestMirror(primary.adapter, mirror.adapter, {
      maxLagBytes: 64 * 1024,
      mirrorTimeoutMs: 400,
    });

    const result = await engine.forward(await request(BODY));
    const immediate = result.mirror;
    assert.equal(immediate.state, 'still-cleaning');
    assert.equal(immediate.cleanupPending, true);
    assert.equal(immediate.allInputDelivered, false, 'input is not yet fully forwarded');

    const settled = await result.waitForMirror();
    assert.equal(settled.state, 'complete');
    await engine.dispose();
  });
});

// ---------------------------------------------------------------------------
// 7. Concurrency accounting
// ---------------------------------------------------------------------------

describe('mirror concurrency', () => {
  it('skips a new mirror when every unexited adapter holds a slot', async () => {
    const primary = createPrimary();
    const firstExit = deferred<void>();
    let sendCount = 0;
    const mirror = createMirror({
      exitGate: firstExit,
      closeBehaviour: 'ignores',
    });
    const originalSend = mirror.adapter.send.bind(mirror.adapter);
    const instrumented = {
      send(request: Parameters<typeof originalSend>[0]) {
        sendCount += 1;
        return originalSend(request);
      },
    };
    const engine = createRequestMirror(primary.adapter, instrumented, {
      maxConcurrentMirrors: 1,
      mirrorTimeoutMs: 500,
    });

    const first = await engine.forward(await request(BODY));
    assert.equal(engine.activeMirrorCount(), 1);
    assert.equal(sendCount, 1);

    const second = await engine.forward(await request(BODY));
    assert.equal(second.mirror.state, 'not-started');
    assert.equal(second.mirror.stopReason?.kind, 'capacity');
    assert.equal(sendCount, 1, 'the mirror adapter was not invoked while full');
    assert.equal(primary.text(), bodyText() + bodyText());

    firstExit.resolve();
    await first.waitForMirror();
    assert.equal(engine.activeMirrorCount(), 0);

    const third = await engine.forward(await request(BODY));
    assert.equal(third.mirror.started, true, 'capacity is available once the adapter exited');
    await third.waitForMirror();
    await engine.dispose();
  });

  it('does not free a slot on cancellation before the adapter actually exits', async () => {
    const primary = createPrimary();
    const exitGate = deferred<void>();
    let sendCount = 0;
    const mirror = createMirror({ exitGate, closeBehaviour: 'ignores' });
    const originalSend = mirror.adapter.send.bind(mirror.adapter);
    const instrumented = {
      send(request: Parameters<typeof originalSend>[0]) {
        sendCount += 1;
        return originalSend(request);
      },
    };
    const engine = createRequestMirror(primary.adapter, instrumented, {
      maxConcurrentMirrors: 1,
      mirrorTimeoutMs: 1000,
    });

    const first = await engine.forward(await request(BODY));
    assert.equal(engine.activeMirrorCount(), 1);

    // Cancel the mirror. It has not exited, so the slot must stay held. The
    // truncation itself is recorded immediately.
    engine.cancelMirrors('test cancellation');
    await sleep(10);
    assert.equal(engine.activeMirrorCount(), 1, 'slot is held until the adapter exits');
    assert.equal(engine.lastMirrorStatus()?.state, 'truncated');
    assert.equal(engine.lastMirrorStatus()?.outcome, 'truncated');
    assert.equal(engine.lastMirrorStatus()?.cleanupPending, true);

    const blocked = await engine.forward(await request(BODY));
    assert.equal(blocked.mirror.stopReason?.kind, 'capacity');
    assert.equal(sendCount, 1);

    // Only the real exit frees capacity.
    exitGate.resolve();
    await first.waitForMirror();
    assert.equal(engine.activeMirrorCount(), 0);

    const next = await engine.forward(await request(BODY));
    assert.equal(next.mirror.started, true);
    await next.waitForMirror();
    await engine.dispose();
  });

  it('counts a mirror abandoned before start until its late response is reclaimed', async () => {
    const primary = createPrimary();
    const late = deferred<void>();
    const mirror = createMirror({ prepareGate: late });
    const engine = createRequestMirror(primary.adapter, mirror.adapter, {
      maxConcurrentMirrors: 1,
      mirrorTimeoutMs: 500,
    });

    const first = await engine.forward(await request(BODY));
    assert.equal(first.mirror.abandoned, true);
    // The adapter has not answered: its resource still holds the slot.
    assert.equal(engine.activeMirrorCount(), 1);

    const second = await engine.forward(await request(BODY));
    assert.equal(second.mirror.stopReason?.kind, 'capacity');

    late.resolve();
    await first.waitForMirror();
    assert.equal(engine.activeMirrorCount(), 0, 'reclaimed response releases the slot');
    await engine.dispose();
  });
});

// ---------------------------------------------------------------------------
// 8. Status distinction
// ---------------------------------------------------------------------------

describe('mirror status query', () => {
  it('distinguishes all four states across attempts', async () => {
    const primary = createPrimary();
    const exitGate = deferred<void>();
    const mirror = createMirror({ exitGate });
    const engine = createRequestMirror(primary.adapter, mirror.adapter, {
      maxLagBytes: 64 * 1024,
      mirrorTimeoutMs: 500,
      maxConcurrentMirrors: 1,
    });

    // not-started: no mirror adapter at all.
    const bare = createRequestMirror(primary.adapter, null);
    const noMirror = await bare.forward(await request(BODY));
    assert.equal(noMirror.mirror.state, 'not-started');
    await bare.dispose();

    // still-cleaning: started but not exited.
    const running = await engine.forward(await request(BODY));
    assert.equal(running.mirror.state, 'still-cleaning');

    exitGate.resolve();
    const complete = await running.waitForMirror();
    assert.equal(complete.state, 'complete');

    // truncated: a lag-limited mirror.
    const lagging = createMirror({ consumeDelayMs: 30 });
    const lagEngine = createRequestMirror(primary.adapter, lagging.adapter, {
      maxLagBytes: 4,
      mirrorTimeoutMs: 300,
    });
    const truncated = await lagEngine.forward(await request(BODY));
    const truncatedStatus = await truncated.waitForMirror();
    assert.equal(truncatedStatus.state, 'truncated');
    assert.equal(truncatedStatus.truncated, true);
    assert.equal(truncatedStatus.allInputDelivered, false);
    await lagEngine.dispose();
    await engine.dispose();
  });

  it('exposes a history per attempt id', async () => {
    const primary = createPrimary();
    const mirror = createMirror();
    const engine = createRequestMirror(primary.adapter, mirror.adapter, {
      mirrorTimeoutMs: 500,
    });
    const result = await engine.forward(await request(BODY));
    await result.waitForMirror();
    const statuses = engine.getMirrorStatuses();
    assert.equal(statuses.length, 1);
    const id = statuses[0]!.id!;
    assert.equal(engine.getMirrorStatus(id)?.state, 'complete');
    await engine.dispose();
  });
});

// ---------------------------------------------------------------------------
// 9. Early success header is not completion
// ---------------------------------------------------------------------------

describe('completion evidence', () => {
  it('does not accept an early success response as complete', async () => {
    const primary = createPrimary();
    const exitGate = deferred<void>();
    const mirror = createMirror({ exitGate, exitImmediately: true });
    const engine = createRequestMirror(primary.adapter, mirror.adapter, {
      maxLagBytes: 64 * 1024,
      mirrorTimeoutMs: 500,
    });

    const result = await engine.forward(await request(BODY));
    // The mirror reports a 202 header instantly, but its input was never read.
    assert.equal(result.mirror.mirrorStatusCode, 202);
    assert.notEqual(result.mirror.state, 'complete');
    assert.equal(result.mirror.allInputDelivered, false);
    assert.equal(result.mirror.forwardedBytes, 0);

    const settled = await result.waitForMirror();
    assert.equal(settled.state, 'truncated');
    assert.equal(settled.allInputDelivered, false);
    assert.equal(mirror.record.bytes, 0);

    exitGate.resolve();
    await engine.dispose();
  });

  it('accepts a body-only exit signal', async () => {
    const primary = createPrimary();
    const mirror = createMirror({ exitMode: 'body' });
    const engine = createRequestMirror(primary.adapter, mirror.adapter, {
      mirrorTimeoutMs: 500,
    });
    const result = await engine.forward(await request(BODY));
    const status = await result.waitForMirror();
    assert.equal(status.state, 'complete');
    assert.equal(status.allInputDelivered, true);
    assert.equal(mirror.text(), bodyText());
    await engine.dispose();
  });

  it('completes a mirror with no exit signal only after the whole input was read', async () => {
    const primary = createPrimary();
    const mirror = createMirror({ exitMode: 'none' });
    const engine = createRequestMirror(primary.adapter, mirror.adapter, {
      mirrorTimeoutMs: 200,
    });
    const result = await engine.forward(await request(BODY));
    // Immediately after the primary response the mirror may not have finished.
    const settled = await result.waitForMirror();
    assert.equal(settled.state, 'complete');
    assert.equal(settled.allInputDelivered, true);
    assert.equal(settled.forwardedBytes, bodyText().length);
    assert.equal(mirror.text(), bodyText());
    assert.equal(primary.text(), bodyText());
    await engine.dispose();
  });

  it('truncates a no-exit-signal mirror that stops reading early', async () => {
    const primary = createPrimary();
    const stall = deferred<void>();
    const mirror = createMirror({ exitMode: 'none', consumeGate: stall });
    const engine = createRequestMirror(primary.adapter, mirror.adapter, {
      mirrorTimeoutMs: 40,
    });
    const result = await engine.forward(await request(BODY));
    const settled = await result.waitForMirror();
    assert.equal(settled.state, 'truncated');
    assert.equal(settled.stopReason?.kind, 'timeout');
    assert.equal(settled.allInputDelivered, false);
    assert.equal(primary.text(), bodyText());
    stall.resolve();
    await engine.dispose();
  });
});

// ---------------------------------------------------------------------------
// Misc: hooks, errors, disposal
// ---------------------------------------------------------------------------

describe('engine lifecycle', () => {
  it('exposes cancel error types for mirror consumers', async () => {
    const primary = createPrimary();
    const mirror = createMirror({ consumeDelayMs: 100 });
    const engine = createRequestMirror(primary.adapter, mirror.adapter, {
      maxLagBytes: 2,
      mirrorTimeoutMs: 300,
    });
    const result = await engine.forward(await request(BODY));
    const status = await result.waitForMirror();
    // The mirror input surfaces MirrorCancelledError to its consumer.
    assert.notEqual(status.state, 'complete');
    if (mirror.record.consumeError) {
      assert.ok(mirror.record.consumeError instanceof MirrorCancelledError);
    }
    await engine.dispose();
  });

  it('dispose waits for the mirrors it cancelled', async () => {
    const primary = createPrimary();
    const exitGate = deferred<void>();
    const mirror = createMirror({ exitGate });
    const engine = createRequestMirror(primary.adapter, mirror.adapter, {
      mirrorTimeoutMs: 500,
    });
    const result = await engine.forward(await request(BODY));
    assert.equal(result.mirror.state, 'still-cleaning');

    setTimeout(() => exitGate.resolve(), 10);
    await engine.dispose();
    assert.equal(engine.activeMirrorCount(), 0);
    await assert.rejects(engine.forward(await request(BODY)), /disposed/);
  });

  it('propagates primary failures to the caller', async () => {
    const primary = createPrimary({ failOnWrite: 1 });
    const mirror = createMirror();
    const engine = createRequestMirror(primary.adapter, mirror.adapter, {
      mirrorTimeoutMs: 200,
    });
    await assert.rejects(engine.forward(await request(BODY)), /primary write 1 failed/);
    await engine.dispose();
  });
});
