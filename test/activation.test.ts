import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SchemaRegistry } from '../src/registry.ts';
import type { Schema, WireValue } from '../src/types.ts';
import {
  CompatibilityError,
  ParseError,
  SchemaValidationError,
  renderPath,
} from '../src/errors.ts';
import { decodeWire, encodeWire } from '../src/wire.ts';
import { analyzeStandalonePair, sameRoute } from './helpers.ts';

/**
 * A message envelope that gained a brand new branch in v2:
 *   v1: union { created: string }
 *   v2: union { created: string, count: i64 }
 *
 * v1 writers stay readable by v2 readers (same `created` tag), but a v2
 * writer may emit `count`, which no v1 reader knows how to read. This is the
 * classic "old consumer is offline, enable a version it cannot understand"
 * transition the candidate/activation path exists for.
 */
function envelopeV1(): Schema {
  return {
    version: 'app-v1',
    types: {},
    root: {
      kind: 'union',
      branches: [{ tag: 'created', type: { kind: 'string' } }],
    },
  };
}

function envelopeV2(): Schema {
  return {
    version: 'app-v2',
    types: {},
    root: {
      kind: 'union',
      branches: [
        { tag: 'created', type: { kind: 'string' } },
        { tag: 'count', type: { kind: 'i64' } },
      ],
    },
  };
}

describe('candidate registration and activation', () => {
  it('validates a candidate schema by itself and keeps it inert', () => {
    const registry = new SchemaRegistry();
    registry.register(envelopeV1(), 'bidirectional');

    const result = registry.registerCandidate(envelopeV2());
    assert.equal(result.version, 'app-v2');

    // The candidate is staged, not registered: it serves no traffic yet.
    assert.deepEqual(registry.listCandidates(), ['app-v2']);
    assert.deepEqual(registry.listVersions(), ['app-v1']);
    assert.equal(registry.has('app-v2'), false);
    assert.equal(registry.hasCandidate('app-v2'), true);
    assert.throws(
      () => registry.parse('app-v2', { tag: 'created', value: 'x' }),
      (err: unknown) => err instanceof ParseError && err.reason === 'unknown-version',
    );
  });

  it('rejects a malformed candidate while still validating only its own structure', () => {
    const registry = new SchemaRegistry();
    const malformed: Schema = {
      version: 'app-bad',
      types: {},
      root: { kind: 'ref', name: 'Missing' },
    };
    assert.throws(
      () => registry.registerCandidate(malformed),
      SchemaValidationError,
    );
    assert.deepEqual(registry.listCandidates(), []);
  });

  it('rejects staging a name that is already registered or staged', () => {
    const registry = new SchemaRegistry();
    registry.register(envelopeV1(), 'bidirectional');
    assert.throws(
      () => registry.registerCandidate(envelopeV1()),
      SchemaValidationError,
    );

    registry.registerCandidate(envelopeV2());
    assert.throws(
      () => registry.registerCandidate(envelopeV2()),
      SchemaValidationError,
    );
    assert.deepEqual(registry.listCandidates(), ['app-v2']);
  });

  it('stages the new write version, fails activation while the old reader stays, then succeeds once it exits', () => {
    const registry = new SchemaRegistry();

    // The old version is live and serves archived messages.
    registry.register(envelopeV1(), 'bidirectional');

    // Publish an initial manifest so we can prove a failed activation keeps
    // serving the previous one.
    const initial = registry.activate({
      writeVersions: ['app-v1'],
      readVersions: ['app-v1'],
    });
    assert.deepEqual(initial.writeVersions, ['app-v1']);
    assert.deepEqual(initial.readVersions, ['app-v1']);

    // Step 1: the new write version registers as a candidate on its own.
    const staged = registry.registerCandidate(envelopeV2());
    assert.equal(staged.version, 'app-v2');
    assert.deepEqual(registry.listCandidates(), ['app-v2']);

    // Step 2: activating with the old reader still listed must fail, because
    // a v2 writer may emit `count` which the v1 reader cannot read.
    let failure: CompatibilityError | undefined;
    try {
      registry.activate({
        writeVersions: ['app-v2'],
        readVersions: ['app-v1', 'app-v2'],
      });
      assert.fail('activation should have failed');
    } catch (err) {
      assert.ok(err instanceof CompatibilityError);
      failure = err;
    }
    assert.equal(failure.writerVersion, 'app-v2');
    assert.equal(failure.readerVersion, 'app-v1');
    assert.equal(failure.reason, 'unknown-union-tag');
    assert.deepEqual(failure.path[failure.path.length - 1], {
      kind: 'union-branch',
      tag: 'count',
    });
    assert.match(renderPath(failure.path), /tag:count/);

    // The failure left state untouched: no promotion, previous manifest live.
    assert.deepEqual(registry.listCandidates(), ['app-v2']);
    assert.deepEqual(registry.listVersions(), ['app-v1']);
    const stillServing = registry.getActiveManifest();
    assert.equal(stillServing, initial);
    assert.deepEqual(stillServing?.writeVersions, ['app-v1']);
    assert.deepEqual(stillServing?.readVersions, ['app-v1']);

    // The counterexample is encodable and reproduces the same reason/path.
    const counterexample = failure.counterexample as WireValue;
    assert.deepEqual(counterexample, { tag: 'count', value: 0n });
    assert.deepEqual(decodeWire(encodeWire(counterexample)), counterexample);
    const standalone = analyzeStandalonePair(envelopeV2(), envelopeV1());
    assert.equal(standalone.writerVersion, 'app-v2');
    assert.equal(standalone.readerVersion, 'app-v1');
    assert.equal(standalone.reason, failure.reason);
    assert.ok(sameRoute(standalone.path, failure.path));

    // Step 3: the old reader exits the read set; activation now succeeds and
    // publishes both sets together with a plan for every write -> read pair.
    const manifest = registry.activate({
      writeVersions: ['app-v2'],
      readVersions: ['app-v2'],
    });
    assert.deepEqual(manifest.writeVersions, ['app-v2']);
    assert.deepEqual(manifest.readVersions, ['app-v2']);
    assert.equal(manifest.plans.length, 1);
    assert.equal(manifest.plans[0].writerVersion, 'app-v2');
    assert.equal(manifest.plans[0].readerVersion, 'app-v2');
    assert.equal(manifest.plans[0].plan.compatible, true);

    // The candidate is promoted to a registered version and no longer staged.
    assert.deepEqual(registry.listCandidates(), []);
    assert.equal(registry.has('app-v2'), true);
    assert.deepEqual(registry.listVersions(), ['app-v1', 'app-v2']);

    // Step 4: archived messages still parse with the named old schema version.
    const archived = encodeWire({ tag: 'created', value: 'archived-order' });
    assert.deepEqual(registry.parse('app-v1', decodeWire(archived)), {
      tag: 'created',
      value: 'archived-order',
    });
  });

  it('checks every write -> read combination and reports the first failing pair', () => {
    // A version whose branches are a subset of the old reader's, so this pair
    // is compatible and any failure must be pinned to the other writer.
    const compatibleV2: Schema = {
      version: 'app-v2-safe',
      types: {},
      root: {
        kind: 'union',
        branches: [{ tag: 'created', type: { kind: 'string' } }],
      },
    };

    const registry = new SchemaRegistry();
    registry.register(envelopeV1(), 'bidirectional');
    registry.registerCandidate(compatibleV2);
    registry.registerCandidate(envelopeV2());

    let failure: CompatibilityError | undefined;
    try {
      registry.activate({
        writeVersions: ['app-v1', 'app-v2-safe', 'app-v2'],
        readVersions: ['app-v1'],
      });
      assert.fail('activation should have failed');
    } catch (err) {
      assert.ok(err instanceof CompatibilityError);
      failure = err;
    }
    assert.equal(failure.writerVersion, 'app-v2');
    assert.equal(failure.readerVersion, 'app-v1');
    assert.equal(registry.getActiveManifest(), undefined);
    // Nothing was promoted by the failed activation.
    assert.equal(registry.has('app-v2-safe'), false);
    assert.equal(registry.has('app-v2'), false);
  });

  it('publishes the full manifest and plans when every pair is compatible', () => {
    const registry = new SchemaRegistry();
    registry.registerCandidate(envelopeV1());
    registry.registerCandidate(envelopeV2());

    const manifest = registry.activate({
      writeVersions: ['app-v1', 'app-v2'],
      readVersions: ['app-v2'],
    });
    assert.deepEqual(manifest.writeVersions, ['app-v1', 'app-v2']);
    assert.deepEqual(manifest.readVersions, ['app-v2']);
    assert.deepEqual(
      manifest.plans.map((p) => `${p.writerVersion}=>${p.readerVersion}`),
      ['app-v1=>app-v2', 'app-v2=>app-v2'],
    );
    for (const pair of manifest.plans) {
      assert.equal(pair.plan.compatible, true);
    }
    assert.deepEqual(registry.listVersions(), ['app-v1', 'app-v2']);
    assert.deepEqual(registry.listCandidates(), []);

    // Both published versions resolve through the same reusable plan API.
    assert.deepEqual(
      registry.parseAcross('app-v1', 'app-v2', { tag: 'created', value: 'a' }),
      { tag: 'created', value: 'a' },
    );
    assert.deepEqual(
      registry.parseAcross('app-v2', 'app-v2', { tag: 'count', value: 7n }),
      { tag: 'count', value: 7n },
    );
  });

  it('requires non-empty, known version sets without changing state', () => {
    const registry = new SchemaRegistry();
    registry.register(envelopeV1(), 'bidirectional');

    assert.throws(
      () => registry.activate({ writeVersions: [], readVersions: ['app-v1'] }),
      RangeError,
    );
    assert.throws(
      () => registry.activate({ writeVersions: ['app-v1'], readVersions: [] }),
      RangeError,
    );
    assert.throws(
      () =>
        registry.activate({
          writeVersions: ['app-v1'],
          readVersions: ['ghost'],
        }),
      (err: unknown) => err instanceof ParseError && err.reason === 'unknown-version',
    );
    assert.equal(registry.getActiveManifest(), undefined);
    assert.deepEqual(registry.listVersions(), ['app-v1']);
  });

  it('keeps legacy register() direction behaviour independently of candidates', () => {
    // Existing register calls are unaffected: a forward-incompatible version
    // still fails `register(..., 'backward')` atomically, exactly as before.
    const registry = new SchemaRegistry();
    registry.register(envelopeV1(), 'bidirectional');
    assert.throws(
      () => registry.register(envelopeV2(), 'forward'),
      (err: unknown) =>
        err instanceof CompatibilityError && err.reason === 'unknown-union-tag',
    );
    assert.deepEqual(registry.listVersions(), ['app-v1']);
    assert.deepEqual(registry.listCandidates(), []);
  });
});
