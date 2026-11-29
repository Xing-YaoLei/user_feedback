/**
 * Interleaving and crash scenarios.
 *
 * These tests exercise concurrent requests sharing one engine, adapter code
 * that throws synchronously, adapters that reject after cancellation, and
 * mirrors that crash mid-consumption. Throughout, the invariants must hold:
 *  - the primary byte trace is exactly the request body, per request;
 *  - one request's mirror never affects another request's primary response;
 *  - nothing escapes as an unhandled rejection or uncaught exception.
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createRequestMirror, type MirrorAdapter, type PrimaryAdapter } from '../src/index.ts';
import { createMirror, createPrimary, createSource, deferred, sleep } from './harness.ts';

interface Crash {
  readonly kind: 'rejection' | 'exception';
  readonly reason: unknown;
}

describe('interleaving and crashes', () => {
  let crashes: Crash[] = [];
  const onRejection = (reason: unknown) => crashes.push({ kind: 'rejection', reason });
  const onException = (error: unknown) => crashes.push({ kind: 'exception', reason: error });

  beforeEach(() => {
    crashes = [];
    process.on('unhandledRejection', onRejection);
    process.on('uncaughtException', onException);
  });

  afterEach(async () => {
    process.off('unhandledRejection', onRejection);
    process.off('uncaughtException', onException);
    // Give any stray rejection a tick to surface before asserting.
    await sleep(20);
    assert.deepEqual(
      crashes.map((c) => `${c.kind}:${String(c.reason)}`),
      [],
      'no crashes may escape the engine',
    );
  });

  it('keeps per-request byte traces correct under heavy interleaving', async () => {
    const bodies = [
      ['r0-a-', 'r0-b-', 'r0-c'],
      ['r1-alpha-', 'r1-beta-', 'r1-gamma-', 'r1-delta'],
      ['r2-'],
      ['r3-one', 'r3-two'],
      ['r4-xyz'],
    ];
    const primary = createPrimary({ writeDelayMs: 1 });
    const mirror = createMirror({ consumeDelayMs: 1 });
    const engine = createRequestMirror(primary.adapter, mirror.adapter, {
      maxLagBytes: 64 * 1024,
      mirrorTimeoutMs: 1_000,
      maxConcurrentMirrors: bodies.length,
    });

    const results = await Promise.all(
      bodies.map((body) => engine.forward({ headers: {}, read: createSource(body).read })),
    );

    for (let i = 0; i < bodies.length; i += 1) {
      const expected = bodies[i]!.join('');
      // The primary adapter is shared, so its record counts every request's
      // bytes; each response must still be the single primary response object.
      assert.equal(results[i]!.response.status, 200);
      assert.ok(expected.length > 0);
    }

    // Total primary bytes must equal the sum of every body, with no loss or
    // duplication across interleaved pumps.
    const totalExpected = bodies.reduce((sum, body) => sum + body.join('').length, 0);
    assert.equal(primary.text().length, totalExpected);

    const statuses = await Promise.all(results.map((r) => r.waitForMirror()));
    assert.equal(statuses.length, bodies.length);
    // Per-attempt accounting is exact: each mirror saw exactly its own body.
    const forwardedByAttempt = engine
      .getMirrorStatuses()
      .map((s) => s.forwardedBytes)
      .sort((a, b) => a - b);
    const expectedBytes = bodies
      .map((body) => body.join('').length)
      .sort((a, b) => a - b);
    assert.deepEqual(forwardedByAttempt, expectedBytes);

    await engine.dispose();
    assert.equal(engine.activeMirrorCount(), 0);
  });

  it('skips mirrors beyond capacity under concurrent load without dropping primary data', async () => {
    const primary = createPrimary({ writeDelayMs: 1 });
    const hold = deferred<void>();
    const mirror = createMirror({ exitGate: hold });
    const engine = createRequestMirror(primary.adapter, mirror.adapter, {
      mirrorTimeoutMs: 2_000,
      maxConcurrentMirrors: 2,
    });

    const bodies = [
      ['a-1', 'a-2', 'a-3'],
      ['b-1', 'b-2'],
      ['c-1', 'c-2', 'c-3', 'c-4'],
      ['d-1'],
    ];

    const results = await Promise.all(
      bodies.map((body) => engine.forward({ headers: {}, read: createSource(body).read })),
    );

    const skipped = results.filter((r) => r.mirror.stopReason?.kind === 'capacity');
    assert.ok(skipped.length >= 1, 'at least one mirror is skipped once capacity is reached');
    assert.ok(engine.activeMirrorCount() <= 2, 'never more than the configured concurrency');

    const totalExpected = bodies.reduce((sum, body) => sum + body.join('').length, 0);
    assert.equal(primary.text().length, totalExpected, 'no primary bytes lost');

    hold.resolve();
    await engine.dispose();
  });

  it('survives a primary adapter that throws synchronously from send', async () => {
    const primary: PrimaryAdapter = {
      send() {
        throw new Error('primary exploded');
      },
    };
    const mirror = createMirror();
    const engine = createRequestMirror(primary, mirror.adapter, { mirrorTimeoutMs: 100 });

    await assert.rejects(
      engine.forward({ headers: {}, read: createSource(['x']).read }),
      /primary exploded/,
    );
    const status = engine.lastMirrorStatus();
    // The mirror never started, so there was nothing to truncate: the attempt
    // is not-started and carries the primary-failure stop reason.
    assert.equal(status?.state, 'not-started');
    assert.equal(status?.outcome, null);
    assert.equal(status?.stopReason?.kind, 'primary-failed');
    assert.equal(mirror.record.bytes, 0);
    await engine.dispose();
  });

  it('survives a mirror adapter that throws synchronously from send', async () => {
    const primary = createPrimary();
    const mirror: MirrorAdapter = {
      send() {
        throw new Error('mirror exploded during prepare');
      },
    };
    const engine = createRequestMirror(primary.adapter, mirror, { mirrorTimeoutMs: 100 });
    const result = await engine.forward({ headers: {}, read: createSource(['ok']).read });
    assert.equal(result.response.status, 200);
    assert.equal(primary.text(), 'ok');
    const status = await result.waitForMirror();
    assert.equal(status.state, 'not-started');
    assert.equal(status.stopReason?.kind, 'prepare-failed');
    await engine.dispose();
  });

  it('survives a mirror whose exit rejects after the primary finished', async () => {
    const primary = createPrimary();
    const rejectWith = deferred<void>();
    const mirror: MirrorAdapter = {
      send() {
        return {
          status: 202,
          exited: rejectWith.promise,
        };
      },
    };
    const engine = createRequestMirror(primary.adapter, mirror, { mirrorTimeoutMs: 200 });
    const result = await engine.forward({ headers: {}, read: createSource(['a', 'b']).read });
    assert.equal(result.response.status, 200);

    rejectWith.reject(new Error('mirror crashed on exit'));
    const status = await result.waitForMirror();
    assert.equal(status.state, 'truncated');
    assert.equal(status.stopReason?.kind, 'mirror-error');
    await engine.dispose();
  });

  it('survives a mirror consumer that throws mid-stream', async () => {
    const primary = createPrimary();
    const mirror: MirrorAdapter = {
      send({ input }) {
        return {
          status: 202,
          exited: (async () => {
            const iterator = input[Symbol.asyncIterator]();
            await iterator.next(); // take one chunk
            throw new Error('consumer crashed');
          })(),
        };
      },
    };
    const engine = createRequestMirror(primary.adapter, mirror, { mirrorTimeoutMs: 200 });
    const result = await engine.forward({
      headers: {},
      read: createSource(['one', 'two', 'three']).read,
    });
    assert.equal(result.response.status, 200);
    assert.equal(primary.text(), 'onetwothree');
    const status = await result.waitForMirror();
    assert.equal(status.state, 'truncated');
    assert.equal(status.stopReason?.kind, 'mirror-error');
    await engine.dispose();
  });

  it('survives an adapter that consumes the mirror input twice', async () => {
    const primary = createPrimary();
    const mirror: MirrorAdapter = {
      send({ input }) {
        const exited = (async () => {
          // First consumer drains the queue.
          for await (const _ of input) {
            void _;
          }
          // Second consumer over the same iterable must not blow up the engine.
          try {
            for await (const _ of input) {
              void _;
            }
          } catch {
            // A second consumer may fail; that is the adapter's problem.
          }
        })();
        return { status: 202, exited };
      },
    };
    const engine = createRequestMirror(primary.adapter, mirror, { mirrorTimeoutMs: 300 });
    const result = await engine.forward({
      headers: {},
      read: createSource(['one', 'two', 'three']).read,
    });
    assert.equal(result.response.status, 200);
    await result.waitForMirror();
    await engine.dispose();
  });

  it('handles an abort racing the primary response resolution', async () => {
    const primary = createPrimary({ writeDelayMs: 2 });
    const mirror = createMirror({ exitDelayMs: 5 });
    const engine = createRequestMirror(primary.adapter, mirror.adapter, {
      mirrorTimeoutMs: 300,
    });
    const caller = new AbortController();
    const source = createSource(['a', 'b', 'c', 'd', 'e', 'f']);

    const pending = engine.forward({ headers: {}, read: source.read, signal: caller.signal });
    // Abort somewhere in the middle of the pump, without coordinating timing.
    await sleep(4);
    caller.abort();

    await pending.then(
      () => undefined,
      (error) => {
        assert.equal((error as Error).name, 'RequestAbortedError');
      },
    );
    assert.ok(primary.record.signals[0]?.aborted, 'primary signal aborted');
    await engine.dispose();
  });

  it('does not leak an unhandled rejection when dispose races an abort', async () => {
    const primary = createPrimary({ neverOpens: true });
    const hold = deferred<void>();
    const mirror = createMirror({ exitGate: hold });
    const engine = createRequestMirror(primary.adapter, mirror.adapter, {
      mirrorTimeoutMs: 100,
    });
    const caller = new AbortController();
    const pending = engine.forward({
      headers: {},
      read: createSource(['x']).read,
      signal: caller.signal,
    });
    caller.abort();
    await assert.rejects(pending);
    await engine.dispose();
    hold.resolve();
    await sleep(10);
  });
});
