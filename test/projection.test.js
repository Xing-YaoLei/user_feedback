'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  normalizeCapabilities,
  project,
  computeChanges,
  SUPPORTED_MODES,
} = require('../src/projection');

/** A directory with one instance owning all three entry kinds. */
function sampleDocument() {
  return {
    regions: {
      eu: { relay: { capability: 'edge', channel: 'eu-relay-1' } },
      us: { relay: { capability: 'edge', channel: 'us-relay-1' } },
    },
    instances: [
      {
        id: 'alpha',
        endpoints: [
          { id: 'alpha-direct', transport: 'direct', address: '10.0.0.1:8080' },
          { id: 'alpha-relay-eu', transport: 'relay', region: 'eu', address: 'relay://eu/alpha' },
          { id: 'alpha-next', transport: 'next', address: 'tls://alpha.next' },
        ],
      },
      {
        id: 'beta',
        endpoints: [{ id: 'beta-direct', transport: 'direct', address: '10.0.0.2:8080' }],
      },
    ],
  };
}

test('capability defaults describe the legacy client', () => {
  assert.deepEqual(normalizeCapabilities().modes, ['direct']);
  assert.deepEqual(normalizeCapabilities(['relay', 'direct']).modes, ['direct', 'relay']);
  assert.throws(() => normalizeCapabilities('bogus'), TypeError);
  assert.throws(() => normalizeCapabilities({ modes: [] }), TypeError);
  assert.throws(() => normalizeCapabilities({ modes: ['direct'], relayRegions: [] }), TypeError);
  assert.deepEqual(SUPPORTED_MODES, ['direct', 'relay', 'next']);
});

test('legacy client only receives addresses it can dial itself', () => {
  const view = project(sampleDocument());
  assert.deepEqual(
    view.instances.map((entry) => entry.instanceId),
    ['alpha', 'beta'],
  );
  const alpha = view.instances[0];
  assert.deepEqual(alpha.candidates.map((candidate) => candidate.endpointId), ['alpha-direct']);
  assert.equal(alpha.candidates[0].source, 'direct');

  // The next-protocol entry stays invisible: nothing about it is projected.
  const serialized = JSON.stringify(view);
  assert.equal(serialized.includes('alpha-next'), false);
  assert.equal(serialized.includes('tls://alpha.next'), false);
});

test('relay-capable client receives relayed entries and their provenance', () => {
  const view = project(sampleDocument(), ['direct', 'relay']);
  const alpha = view.instances.find((entry) => entry.instanceId === 'alpha');
  assert.deepEqual(
    alpha.candidates.map((candidate) => [candidate.endpointId, candidate.source]),
    [
      ['alpha-direct', 'direct'],
      ['alpha-relay-eu', 'relay'],
    ],
  );
  const relayed = alpha.candidates.find((candidate) => candidate.source === 'relay');
  assert.deepEqual(relayed.relay, { capability: 'edge', channel: 'eu-relay-1' });
  assert.equal(relayed.region, 'eu');
});

test('next-capable client additionally receives the new protocol entry', () => {
  const view = project(sampleDocument(), ['direct', 'relay', 'next']);
  const alpha = view.instances.find((entry) => entry.instanceId === 'alpha');
  const next = alpha.candidates.find((candidate) => candidate.source === 'next');
  assert.ok(next, 'next entry should be a candidate');
  assert.equal(next.address, 'tls://alpha.next');
});

test('entries are sorted by instance identity, then by priority and source', () => {
  const document = {
    regions: {},
    instances: [
      {
        id: 'zeta',
        endpoints: [
          { id: 'z-relay', transport: 'relay', region: 'lonely', address: 'relay://z' },
          { id: 'z-direct-b', transport: 'direct', address: '10.0.0.9:1' },
          { id: 'z-direct-a', transport: 'direct', address: '10.0.0.9:0' },
        ],
      },
      { id: 'alpha', endpoints: [{ id: 'a', transport: 'direct', address: '10.0.0.1:0' }] },
    ],
  };
  const view = project(document);
  assert.deepEqual(view.instances.map((entry) => entry.instanceId), ['alpha', 'zeta']);
  // 'lonely' has no relay record, so the relay entry is unreachable and dropped.
  assert.deepEqual(
    view.instances[1].candidates.map((candidate) => candidate.endpointId),
    ['z-direct-a', 'z-direct-b'],
  );
});

test('priority overrides the default source ordering', () => {
  const document = {
    regions: { eu: { relay: { capability: 'edge' } } },
    instances: [
      {
        id: 'alpha',
        endpoints: [
          { id: 'primary', transport: 'relay', region: 'eu', address: 'relay://a', priority: 0 },
          { id: 'backup', transport: 'direct', address: '10.0.0.1:0', priority: 10 },
        ],
      },
    ],
  };
  const view = project(document, ['direct', 'relay']);
  assert.deepEqual(
    view.instances[0].candidates.map((candidate) => candidate.endpointId),
    ['primary', 'backup'],
  );
});

test('a declared relay requirement follows the zone relay record', () => {
  const document = {
    regions: { eu: { relay: { capability: 'edge' } } },
    instances: [
      {
        id: 'alpha',
        endpoints: [
          { id: 'needs-edge', transport: 'direct', region: 'eu', requires: 'edge', address: '10.0.0.1:0' },
          { id: 'no-requirement', transport: 'direct', address: '10.0.0.2:0' },
        ],
      },
    ],
  };

  const healthy = project(document);
  assert.deepEqual(
    healthy.instances[0].candidates.map((candidate) => candidate.endpointId),
    ['needs-edge', 'no-requirement'],
  );
  assert.equal(healthy.instances[0].candidates[0].requires, 'edge');

  const unavailable = structuredClone(document);
  unavailable.regions.eu.relay.available = false;
  assert.deepEqual(
    project(unavailable).instances[0].candidates.map((candidate) => candidate.endpointId),
    ['no-requirement'],
  );

  const otherCapability = structuredClone(document);
  otherCapability.regions.eu.relay.capability = 'edge-v2';
  assert.deepEqual(
    project(otherCapability).instances[0].candidates.map((candidate) => candidate.endpointId),
    ['no-requirement'],
  );

  const missingRecord = structuredClone(document);
  delete missingRecord.regions.eu.relay;
  assert.deepEqual(
    project(missingRecord).instances[0].candidates.map((candidate) => candidate.endpointId),
    ['no-requirement'],
  );
});

test('an instance survives while any candidate is reachable', () => {
  const base = {
    regions: { eu: { relay: { capability: 'edge' } } },
    instances: [
      {
        id: 'alpha',
        endpoints: [
          { id: 'primary', transport: 'direct', address: '10.0.0.1:0' },
          { id: 'backup', transport: 'relay', region: 'eu', address: 'relay://alpha' },
        ],
      },
    ],
  };
  const caps = ['direct', 'relay'];

  const both = project(base, caps);
  assert.equal(both.instances.length, 1);
  assert.deepEqual(
    both.instances[0].candidates.map((candidate) => candidate.endpointId),
    ['primary', 'backup'],
  );

  const primaryDown = structuredClone(base);
  primaryDown.instances[0].endpoints[0].available = false;
  const withBackup = project(primaryDown, caps);
  assert.equal(withBackup.instances.length, 1);
  assert.deepEqual(
    withBackup.instances[0].candidates.map((candidate) => candidate.endpointId),
    ['backup'],
  );

  const allDown = structuredClone(primaryDown);
  allDown.regions.eu.relay.available = false;
  assert.deepEqual(project(allDown, caps).instances, []);
});

test('projection is deterministic and digests depend only on projected content', () => {
  const document = sampleDocument();
  const first = project(document);
  const reordered = {
    instances: [...document.instances].reverse(),
    regions: { us: document.regions.us, eu: document.regions.eu },
  };
  const second = project(reordered);
  assert.equal(first.digest, second.digest);
  assert.deepEqual(first, second);

  // A next-only entry change is invisible to the legacy projection.
  const nextChanged = structuredClone(document);
  nextChanged.instances[0].endpoints[2].available = false;
  assert.equal(project(nextChanged).digest, first.digest);
});

test('invalid documents are rejected', () => {
  assert.throws(() => project(null), TypeError);
  assert.throws(() => project({ regions: [], instances: [] }), TypeError);
  assert.deepEqual(project({ instances: [] }).instances, []);
  assert.throws(
    () => project({ regions: {}, instances: [{ id: 'a', endpoints: [{ transport: 'skynet', address: 'x' }] }] }),
    TypeError,
  );
  assert.throws(
    () => project({ regions: {}, instances: [{ id: 'a', endpoints: [{ transport: 'relay', address: 'x' }] }] }),
    TypeError,
  );
  assert.throws(
    () =>
      project({
        regions: {},
        instances: [
          { id: 'a', endpoints: [{ transport: 'direct', address: 'x', requires: 'edge' }] },
        ],
      }),
    TypeError,
  );
  assert.throws(
    () =>
      project({
        regions: {},
        instances: [
          { id: 'a', endpoints: [{ transport: 'direct', address: 'x' }] },
          { id: 'a', endpoints: [] },
        ],
      }),
    Error,
  );
});

test('diff reports only actual differences from the previous view', () => {
  const previous = project(sampleDocument());
  const next = project(sampleDocument());
  assert.deepEqual(computeChanges(previous, next), []);

  const changed = structuredClone(sampleDocument());
  changed.instances[0].endpoints[0].address = '10.0.0.1:9090';
  const changes = computeChanges(previous, project(changed));
  assert.deepEqual(changes, [
    {
      type: 'candidate-updated',
      instanceId: 'alpha',
      endpointId: 'alpha-direct',
      candidate: {
        endpointId: 'alpha-direct',
        source: 'direct',
        priority: 0,
        address: '10.0.0.1:9090',
      },
      previous: {
        endpointId: 'alpha-direct',
        source: 'direct',
        priority: 0,
        address: '10.0.0.1:8080',
      },
    },
  ]);
});

test('diff of the first view describes every instance as added', () => {
  const changes = computeChanges(null, project(sampleDocument()));
  assert.deepEqual(
    changes.map((change) => [change.type, change.instanceId]),
    [
      ['instance-added', 'alpha'],
      ['instance-added', 'beta'],
    ],
  );
});
