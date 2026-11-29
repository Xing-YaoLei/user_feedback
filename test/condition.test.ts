import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { ManualClock } from '../src/clock.ts';
import {
  ConditionConflictError,
  CursorExpiredError,
  InvalidTokenError,
  RegistryError,
  SessionExpiredError,
} from '../src/index.ts';
import { Registry } from '../src/registry.ts';
import { DiscoveryClient } from '../src/client.ts';

function makeRegistry(overrides: Record<string, unknown> = {}): {
  registry: Registry;
  clock: ManualClock;
} {
  const clock = new ManualClock();
  const registry = new Registry(
    { pageTtlMs: 100, watchTtlMs: 100, watchBacklogLimit: 4, ...overrides },
    clock,
  );
  return { registry, clock };
}

/** Register a session plus a few instances; returns the revision of the batch. */
function seed(registry: Registry, sessionId = 's'): number {
  registry.createSession({ id: sessionId, ttlMs: 1000 });
  return registry.mutate(sessionId, [
    { type: 'put', key: 'svc/a', data: { host: 'a1' } },
    { type: 'put', key: 'svc/b', data: { host: 'b1' } },
    { type: 'put', key: 'svc/c', data: { host: 'c1' } },
  ]).revision;
}

describe('registry: conditional writes (mutateIf)', () => {
  let registry: Registry;
  let clock: ManualClock;
  beforeEach(() => {
    ({ registry, clock } = makeRegistry());
  });

  it('commits with one batch revision when the read set is unchanged', () => {
    const observed = seed(registry);
    const watch = registry.watch({ prefix: 'svc/' });

    const result = registry.mutateIf(
      's',
      { observedRevision: observed, readSet: ['svc/a', 'svc/b'] },
      [{ type: 'put', key: 'svc/d', data: { host: 'd1' } }],
    );

    assert.equal(result.revision, observed + 1);
    assert.equal(registry.currentRevision, observed + 1);
    assert.equal(result.events.length, 1);
    assert.equal(result.events[0]!.key, 'svc/d');
    // Subscribers observe the committed batch.
    const messages = watch.consume();
    assert.equal(messages.length, 1);
    assert.equal(messages[0]!.type, 'changes');
    assert.equal((messages[0] as { revision: number }).revision, result.revision);
  });

  it('rejects when a read-set key was overwritten after the observation', () => {
    const observed = seed(registry);
    registry.mutate('s', [{ type: 'put', key: 'svc/b', data: { host: 'b2' } }]);
    const revisionBefore = registry.currentRevision;
    const watch = registry.watch({ prefix: 'svc/' });

    assert.throws(
      () =>
        registry.mutateIf(
          's',
          { observedRevision: observed, readSet: ['svc/a', 'svc/b'] },
          [{ type: 'put', key: 'svc/d', data: {} }],
        ),
      (error: unknown) => {
        assert.ok(error instanceof ConditionConflictError);
        assert.deepEqual(error.conflictKeys, ['svc/b']);
        assert.equal(error.observedRevision, observed);
        return true;
      },
    );
    // Failed write consumed no revision and delivered no events.
    assert.equal(registry.currentRevision, revisionBefore);
    assert.equal(registry.viewAt('svc/d', registry.currentRevision), null);
    assert.equal(watch.consume()[0]!.type, 'progress');
  });

  it('treats removal by lease termination as a change', () => {
    const observed = seed(registry);
    registry.createSession({ id: 'other', ttlMs: 10 });
    registry.mutate('other', [{ type: 'put', key: 'svc/x', data: {} }]);
    clock.advance(11);
    registry.sweepNow(); // lease termination removes svc/x in its own batch

    assert.throws(
      () =>
        registry.mutateIf(
          's',
          { observedRevision: observed, readSet: ['svc/x'] },
          [{ type: 'put', key: 'svc/d', data: {} }],
        ),
      (error: unknown) =>
        error instanceof ConditionConflictError &&
        error.conflictKeys.length === 1 &&
        error.conflictKeys[0] === 'svc/x',
    );
  });

  it('treats delete + identical re-create as a change', () => {
    const observed = seed(registry);
    const live = registry.viewAt('svc/a', registry.currentRevision)!;
    registry.mutate('s', [
      { type: 'delete', key: 'svc/a', expectedGeneration: live.generation },
    ]);
    registry.mutate('s', [{ type: 'put', key: 'svc/a', data: { host: 'a1' } }]); // same data

    assert.throws(
      () =>
        registry.mutateIf(
          's',
          { observedRevision: observed, readSet: ['svc/a'] },
          [{ type: 'put', key: 'svc/d', data: {} }],
        ),
      (error: unknown) =>
        error instanceof ConditionConflictError &&
        error.conflictKeys.length === 1 &&
        error.conflictKeys[0] === 'svc/a',
    );
  });

  it('treats missing → present → missing as a change', () => {
    const observed = seed(registry);
    registry.mutate('s', [{ type: 'put', key: 'svc/ghost', data: {} }]);
    const ghost = registry.viewAt('svc/ghost', registry.currentRevision)!;
    registry.mutate('s', [
      { type: 'delete', key: 'svc/ghost', expectedGeneration: ghost.generation },
    ]);
    // Key is missing again, exactly as at observation time.
    assert.equal(registry.viewAt('svc/ghost', registry.currentRevision), null);

    assert.throws(
      () =>
        registry.mutateIf(
          's',
          { observedRevision: observed, readSet: ['svc/ghost'] },
          [{ type: 'put', key: 'svc/d', data: {} }],
        ),
      (error: unknown) =>
        error instanceof ConditionConflictError &&
        error.conflictKeys.length === 1 &&
        error.conflictKeys[0] === 'svc/ghost',
    );
  });

  it('allows keys missing at observation that are still missing, rejects newly created ones', () => {
    const observed = seed(registry);
    // svc/missing never existed: condition passes.
    const ok = registry.mutateIf(
      's',
      { observedRevision: observed, readSet: ['svc/a', 'svc/missing'] },
      [{ type: 'put', key: 'svc/d', data: {} }],
    );
    assert.equal(ok.revision, observed + 1);

    // A key that appeared after the observation conflicts.
    registry.mutate('s', [{ type: 'put', key: 'svc/new', data: {} }]);
    assert.throws(
      () =>
        registry.mutateIf(
          's',
          { observedRevision: observed, readSet: ['svc/new'] },
          [{ type: 'put', key: 'svc/e', data: {} }],
        ),
      ConditionConflictError,
    );
  });

  it('ignores changes outside the read set (no global revision retry)', () => {
    const observed = seed(registry);
    // Unrelated keys move the global revision far past the observation.
    registry.mutate('s', [{ type: 'put', key: 'other/1', data: {} }]);
    registry.mutate('s', [{ type: 'put', key: 'svc/c', data: { host: 'c2' } }]);

    const result = registry.mutateIf(
      's',
      { observedRevision: observed, readSet: ['svc/a', 'svc/b'] },
      [{ type: 'put', key: 'svc/d', data: {} }],
    );
    assert.equal(result.revision, registry.currentRevision);
  });

  it('guards read-only dependencies that the batch does not write', () => {
    const observed = seed(registry);
    registry.mutate('s', [{ type: 'put', key: 'svc/b', data: { host: 'b2' } }]);

    // The batch only writes svc/a, but the decision depended on svc/b.
    assert.throws(
      () =>
        registry.mutateIf(
          's',
          { observedRevision: observed, readSet: ['svc/b'] },
          [{ type: 'put', key: 'svc/a', data: { host: 'a2' } }],
        ),
      (error: unknown) =>
        error instanceof ConditionConflictError &&
        error.conflictKeys.length === 1 &&
        error.conflictKeys[0] === 'svc/b',
    );
  });

  it('reports every conflicting key sorted and de-duplicated', () => {
    const observed = seed(registry);
    registry.mutate('s', [
      { type: 'put', key: 'svc/b', data: { host: 'b2' } },
      { type: 'put', key: 'svc/a', data: { host: 'a2' } },
    ]);

    assert.throws(
      () =>
        registry.mutateIf(
          's',
          { observedRevision: observed, readSet: ['svc/b', 'svc/a', 'svc/b', 'svc/c'] },
          [{ type: 'put', key: 'svc/d', data: {} }],
        ),
      (error: unknown) => {
        assert.ok(error instanceof ConditionConflictError);
        assert.deepEqual(error.conflictKeys, ['svc/a', 'svc/b']);
        return true;
      },
    );
  });

  it('a failed condition consumes no revision, so the next write gets the next number', () => {
    const observed = seed(registry);
    registry.mutate('s', [{ type: 'put', key: 'svc/a', data: { host: 'a2' } }]);
    const revisionBefore = registry.currentRevision;

    assert.throws(
      () =>
        registry.mutateIf(
          's',
          { observedRevision: observed, readSet: ['svc/a'] },
          [{ type: 'put', key: 'svc/d', data: {} }],
        ),
      ConditionConflictError,
    );

    const result = registry.mutate('s', [{ type: 'put', key: 'svc/d', data: {} }]);
    assert.equal(result.revision, revisionBefore + 1);
  });

  it('signals a snapshot re-read when the observed revision was compacted', () => {
    const observed = seed(registry);
    registry.mutate('s', [{ type: 'put', key: 'svc/a', data: { host: 'a2' } }]);
    registry.compact(registry.currentRevision); // compact away the observation
    const revisionBefore = registry.currentRevision;

    assert.throws(
      () =>
        registry.mutateIf(
          's',
          { observedRevision: observed, readSet: ['svc/a'] },
          [{ type: 'put', key: 'svc/d', data: {} }],
        ),
      (error: unknown) => {
        assert.ok(error instanceof CursorExpiredError);
        assert.equal(error.kind, 'condition');
        assert.equal(error.reason, 'compacted');
        // The rebuild basis points at a fresh snapshot to re-read.
        assert.equal(error.rebuildBasis.snapshotRevision, registry.currentRevision);
        return true;
      },
    );
    assert.equal(registry.currentRevision, revisionBefore);
  });

  it('still verifies an observation exactly at the compaction boundary', () => {
    seed(registry);
    registry.mutate('s', [{ type: 'put', key: 'svc/a', data: { host: 'a2' } }]);
    registry.compact(1); // compactedRevision = 1, currentRevision = 2

    // Observation at revision 1 (=== compactedRevision) is still verifiable:
    // every version strictly above the compaction target is retained.
    const ok = registry.mutateIf(
      's',
      { observedRevision: 1, readSet: ['svc/b'] },
      [{ type: 'put', key: 'svc/d', data: {} }],
    );
    assert.equal(ok.revision, 3);
    // ...and a change above the target (svc/a rewritten at revision 2) is
    // still detected from the retained version chain.
    assert.throws(
      () =>
        registry.mutateIf(
          's',
          { observedRevision: 1, readSet: ['svc/a'] },
          [{ type: 'put', key: 'svc/e', data: {} }],
        ),
      (error: unknown) =>
        error instanceof ConditionConflictError &&
        error.conflictKeys.length === 1 &&
        error.conflictKeys[0] === 'svc/a',
    );

    // Once the boundary itself is compacted away, the same observation can no
    // longer be verified and signals a snapshot re-read.
    registry.compact(registry.currentRevision);
    assert.throws(
      () =>
        registry.mutateIf(
          's',
          { observedRevision: 1, readSet: ['svc/b'] },
          [{ type: 'put', key: 'svc/f', data: {} }],
        ),
      (error: unknown) => error instanceof CursorExpiredError && error.reason === 'compacted',
    );
  });

  it('validates the condition and batch shape', () => {
    const observed = seed(registry);
    assert.throws(
      () =>
        registry.mutateIf(
          's',
          { observedRevision: registry.currentRevision + 5, readSet: [] },
          [{ type: 'put', key: 'svc/d', data: {} }],
        ),
      InvalidTokenError,
    );
    assert.throws(
      () =>
        registry.mutateIf('s', { observedRevision: observed, readSet: [] }, []),
      RegistryError,
    );
    assert.throws(
      () =>
        registry.mutateIf(
          's',
          { observedRevision: observed, readSet: [''] },
          [{ type: 'put', key: 'svc/d', data: {} }],
        ),
      RegistryError,
    );
    assert.throws(
      () =>
        registry.mutateIf(
          'ghost-session',
          { observedRevision: observed, readSet: [] },
          [{ type: 'put', key: 'svc/d', data: {} }],
        ),
      SessionExpiredError,
    );
  });
});

describe('client: conditional write against the synced snapshot', () => {
  it('commits a batch endpoint replacement only when the directory is unchanged', () => {
    const { registry } = makeRegistry();
    registry.createSession({ id: 'provider', ttlMs: 1000 });
    registry.mutate('provider', [
      { type: 'put', key: 'svc/a', data: { host: 'a1' } },
      { type: 'put', key: 'svc/b', data: { host: 'b1' } },
    ]);

    const client = new DiscoveryClient(registry, { prefix: 'svc/' });
    client.start();
    assert.equal(client.listInstances().length, 2);

    // Decision depends on the whole synced directory; nothing changed.
    const result = client.mutateIfSynced('provider', [
      { type: 'put', key: 'svc/a', data: { host: 'a9' } },
      { type: 'put', key: 'svc/b', data: { host: 'b9' } },
    ]);
    assert.equal(result.events.length, 2);

    // Catch the local directory up with the client's own committed batch.
    client.pumpWatch();

    // Someone else replaces an endpoint behind the client's back.
    registry.mutate('provider', [{ type: 'put', key: 'svc/a', data: { host: 'a3' } }]);

    // The stale client decision is rejected with the conflicting key, and the
    // registry head is unchanged by the failed attempt.
    const headBefore = registry.currentRevision;
    assert.throws(
      () =>
        client.mutateIfSynced('provider', [
          { type: 'put', key: 'svc/b', data: { host: 'b4' } },
        ]),
      (error: unknown) => {
        assert.ok(error instanceof ConditionConflictError);
        assert.deepEqual(error.conflictKeys, ['svc/a']);
        return true;
      },
    );
    assert.equal(registry.currentRevision, headBefore);

    // After catching up via the watch, the same write goes through.
    client.pumpWatch();
    const retry = client.mutateIfSynced('provider', [
      { type: 'put', key: 'svc/b', data: { host: 'b4' } },
    ]);
    assert.equal(retry.revision, headBefore + 1);
    client.close();
  });
});
