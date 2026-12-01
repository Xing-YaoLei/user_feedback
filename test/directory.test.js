'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createDirectory } = require('../src');

/**
 * Deterministic directory used by the subscriber tests. Nothing here depends
 * on real time or external I/O: every update is driven by the test itself, so
 * runs are reproducible.
 */
function initialDocument() {
  return {
    regions: {
      eu: { relay: { capability: 'edge', channel: 'eu-relay-1' } },
    },
    instances: [
      {
        id: 'alpha',
        endpoints: [
          { id: 'alpha-direct', transport: 'direct', address: '10.0.0.1:8080' },
          { id: 'alpha-relay', transport: 'relay', region: 'eu', address: 'relay://eu/alpha' },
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

/** Simple synchronous recorder for subscriber events. */
function recorder() {
  const events = [];
  const handler = (event) => events.push(event);
  handler.events = events;
  return handler;
}

test('a subscriber receives a snapshot and then only actual changes', () => {
  const directory = createDirectory(initialDocument());
  const events = recorder();
  directory.subscribe(['direct', 'relay'], events);

  assert.equal(events.events.length, 1);
  assert.equal(events.events[0].type, 'snapshot');
  assert.equal(events.events[0].revision, 0);

  const next = initialDocument();
  next.instances[1].endpoints[0].address = '10.0.0.2:9090';
  const result = directory.update(next);

  assert.deepEqual(result, { revision: 1, notifications: 1 });
  assert.equal(events.events.length, 2);
  const update = events.events[1];
  assert.equal(update.type, 'update');
  assert.equal(update.revision, 1);
  assert.deepEqual(
    update.changes.map((change) => [change.type, change.instanceId, change.endpointId]),
    [['candidate-updated', 'beta', 'beta-direct']],
  );
  // Only the changed instance is in the diff; alpha is untouched.
  assert.equal(update.changes.length, 1);
});

test('an update that does not change the caller view emits nothing', () => {
  const directory = createDirectory(initialDocument());
  const legacy = recorder();
  directory.subscribe(['direct'], legacy);

  const next = initialDocument();
  // Legacy clients cannot use relay or next entries, so this is a no-op for them.
  next.regions.eu.relay.capability = 'edge-v2';
  next.instances[0].endpoints[2].address = 'tls://alpha.next.v2';
  const result = directory.update(next);

  assert.equal(result.notifications, 0);
  assert.equal(legacy.events.length, 1, 'only the initial snapshot');
});

test('relay and instance changes in one update produce one diff per subscriber', () => {
  const directory = createDirectory(initialDocument());
  const relayCapable = recorder();
  const legacy = recorder();
  directory.subscribe(['direct', 'relay'], relayCapable);
  directory.subscribe(['direct'], legacy);

  const next = initialDocument();
  // Relay record goes away and the direct entry of alpha changes at once.
  delete next.regions.eu.relay;
  next.instances[0].endpoints[0].address = '10.0.0.1:9090';

  const result = directory.update(next);

  assert.equal(result.revision, 1);
  assert.equal(result.notifications, 2);
  assert.equal(relayCapable.events.length, 2);
  assert.equal(legacy.events.length, 2);

  // Relay-capable client: the relay candidate disappears and direct updated.
  assert.deepEqual(
    relayCapable.events[1].changes.map((change) => [change.type, change.endpointId]),
    [
      ['candidate-updated', 'alpha-direct'],
      ['candidate-removed', 'alpha-relay'],
    ],
  );
  // Legacy client: only the address change, never the relay candidate.
  assert.deepEqual(
    legacy.events[1].changes.map((change) => [change.type, change.endpointId]),
    [['candidate-updated', 'alpha-direct']],
  );
});

test('a failed update leaves subscribers and document untouched', () => {
  const directory = createDirectory(initialDocument());
  const events = recorder();
  directory.subscribe(['direct'], events);

  const broken = initialDocument();
  broken.instances[0].endpoints[0].transport = 'skynet';
  assert.throws(() => directory.update(broken), TypeError);

  assert.equal(directory.revision, 0);
  assert.equal(events.events.length, 1);

  // The directory still accepts a valid update afterwards.
  const valid = initialDocument();
  valid.instances[1].endpoints[0].address = '10.0.0.2:9090';
  const result = directory.update(valid);
  assert.equal(result.revision, 1);
  assert.equal(events.events.length, 2);
  assert.equal(events.events[1].changes[0].endpointId, 'beta-direct');
});

test('the last reachable entry disappearing removes the instance', () => {
  const directory = createDirectory(initialDocument());
  const events = recorder();
  directory.subscribe(['direct', 'relay'], events);

  const next = initialDocument();
  next.instances[1].endpoints[0].available = false;
  directory.update(next);

  assert.deepEqual(events.events[1].changes, [{ type: 'instance-removed', instanceId: 'beta' }]);
  assert.deepEqual(
    directory.project(['direct', 'relay']).instances.map((entry) => entry.instanceId),
    ['alpha'],
  );

  // Restoring the entry re-adds the instance.
  const restored = initialDocument();
  directory.update(restored);
  assert.deepEqual(events.events[2].changes, [
    {
      type: 'instance-added',
      instanceId: 'beta',
      candidates: [
        {
          endpointId: 'beta-direct',
          source: 'direct',
          priority: 0,
          address: '10.0.0.2:8080',
        },
      ],
    },
  ]);
});

test('falling back to a backup candidate keeps the instance', () => {
  const directory = createDirectory(initialDocument());
  const events = recorder();
  directory.subscribe(['direct', 'relay'], events);

  // Primary direct entry fails; the relayed backup is still reachable.
  const next = initialDocument();
  next.instances[0].endpoints[0].available = false;
  next.instances[1].endpoints[0].available = false;
  directory.update(next);

  const changes = events.events[1].changes;
  assert.deepEqual(
    changes.map((change) => [change.type, change.instanceId, change.endpointId]),
    [
      ['candidate-removed', 'alpha', 'alpha-direct'],
      ['instance-removed', 'beta', undefined],
    ],
  );
  assert.equal(changes.some((change) => change.instanceId === 'alpha' && change.type === 'instance-removed'), false);
});

test('unsubscribe stops notifications without affecting others', () => {
  const directory = createDirectory(initialDocument());
  const a = recorder();
  const b = recorder();
  const unsubscribe = directory.subscribe(['direct'], a);
  directory.subscribe(['direct'], b);

  unsubscribe();
  const next = initialDocument();
  next.instances[1].endpoints[0].address = '10.0.0.2:9090';
  const result = directory.update(next);

  assert.equal(result.notifications, 1);
  assert.equal(a.events.length, 1);
  assert.equal(b.events.length, 2);
});

test('identical capability profiles are projected once and share results', () => {
  const directory = createDirectory(initialDocument());
  const a = recorder();
  const b = recorder();
  directory.subscribe(['direct'], a);
  directory.subscribe({ modes: ['direct'] }, b);

  const next = initialDocument();
  next.instances[1].endpoints[0].address = '10.0.0.2:9090';
  const result = directory.update(next);

  assert.equal(result.notifications, 2);
  assert.deepEqual(a.events[1].view, b.events[1].view);
  assert.deepEqual(a.events[1].changes, b.events[1].changes);
});

test('closed directory rejects further work', () => {
  const directory = createDirectory(initialDocument());
  directory.close();
  assert.throws(() => directory.update(initialDocument()), /closed/);
  assert.throws(() => directory.subscribe(['direct'], () => {}), /closed/);
});

test('document snapshots are defensive copies', () => {
  const source = initialDocument();
  const directory = createDirectory(source);
  source.instances[0].endpoints[0].address = 'mutated';

  const snapshot = directory.document;
  assert.equal(snapshot.instances[0].endpoints[0].address, '10.0.0.1:8080');

  snapshot.instances[0].endpoints[0].address = 'mutated-again';
  assert.equal(directory.document.instances[0].endpoints[0].address, '10.0.0.1:8080');
});

test('an empty directory projects to an empty view', () => {
  const directory = createDirectory();
  const view = directory.project(['direct', 'relay', 'next']);
  assert.deepEqual(view.instances, []);
  assert.match(view.digest, /^sha256:[0-9a-f]{64}$/);
});
