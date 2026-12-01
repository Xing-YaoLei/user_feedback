'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { project, computeChanges } = require('../src/projection');
const { createDirectory } = require('../src');

function documentWith(priorities) {
  return {
    regions: { eu: { relay: { capability: 'edge' } } },
    instances: [
      {
        id: 'alpha',
        endpoints: [
          { id: 'primary', transport: 'direct', address: '10.0.0.1:0', priority: priorities.primary },
          { id: 'backup', transport: 'direct', address: '10.0.0.2:0', priority: priorities.backup },
        ],
      },
    ],
  };
}

test('candidate reordering is reported when relative order changes', () => {
  const before = project(documentWith({ primary: 0, backup: 10 }));
  const after = project(documentWith({ primary: 20, backup: 0 }));

  assert.deepEqual(
    before.instances[0].candidates.map((candidate) => candidate.endpointId),
    ['primary', 'backup'],
  );
  assert.deepEqual(
    after.instances[0].candidates.map((candidate) => candidate.endpointId),
    ['backup', 'primary'],
  );

  const changes = computeChanges(before, after);
  assert.deepEqual(
    changes.map((change) => change.type),
    ['candidate-updated', 'candidate-updated', 'candidates-reordered'],
  );
  assert.deepEqual(changes.at(-1), {
    type: 'candidates-reordered',
    instanceId: 'alpha',
    endpointIds: ['backup', 'primary'],
  });
});

test('adding a candidate at the end is not reported as a reorder', () => {
  const before = {
    regions: {},
    instances: [{ id: 'alpha', endpoints: [{ id: 'a', transport: 'direct', address: '10.0.0.1:0' }] }],
  };
  const after = structuredClone(before);
  after.instances[0].endpoints.push({ id: 'b', transport: 'direct', address: '10.0.0.2:0' });

  const changes = computeChanges(project(before), project(after));
  assert.deepEqual(
    changes.map((change) => change.type),
    ['candidate-added'],
  );
});

test('an unavailable new-protocol entry never makes a legacy client refresh', () => {
  const base = {
    regions: {},
    instances: [
      {
        id: 'alpha',
        endpoints: [
          { id: 'alpha-direct', transport: 'direct', address: '10.0.0.1:0' },
          { id: 'alpha-next', transport: 'next', address: 'tls://alpha.next' },
        ],
      },
    ],
  };

  const legacyBefore = project(base);
  const nextCapableBefore = project(base, ['direct', 'next']);
  assert.equal(legacyBefore.instances[0].candidates.length, 1);
  assert.equal(nextCapableBefore.instances[0].candidates.length, 2);

  const nextUnavailable = structuredClone(base);
  nextUnavailable.instances[0].endpoints[1].available = false;

  // Legacy client: identical view, therefore no event.
  assert.equal(project(nextUnavailable).digest, legacyBefore.digest);
  // Next-capable client: an actual change.
  assert.notEqual(project(nextUnavailable, ['direct', 'next']).digest, nextCapableBefore.digest);

  const directory = createDirectory(base);
  const legacyEvents = [];
  directory.subscribe(['direct'], (event) => legacyEvents.push(event));
  directory.update(nextUnavailable);
  assert.equal(legacyEvents.length, 1, 'legacy subscriber stays on its snapshot');
});

test('a failing subscriber neither blocks others nor loses its pending change', () => {
  const base = {
    regions: {},
    instances: [
      { id: 'a', endpoints: [{ id: 'a1', transport: 'direct', address: '10.0.0.1:0' }] },
      { id: 'b', endpoints: [{ id: 'b1', transport: 'direct', address: '10.0.0.2:0' }] },
    ],
  };
  const directory = createDirectory(base);

  const good = [];
  let failNextUpdate = true;
  const flaky = (event) => {
    if (event.type === 'update' && failNextUpdate) {
      failNextUpdate = false;
      throw new Error('flaky subscriber');
    }
    good.push(event);
  };

  directory.subscribe(['direct'], flaky);
  directory.subscribe(['direct'], (event) => good.push(event));

  const changed = structuredClone(base);
  changed.instances[0].endpoints[0].address = '10.0.0.9:0';

  assert.throws(() => directory.update(changed), /flaky subscriber/);
  // The healthy subscriber still got the change even though the other threw.
  assert.equal(good.filter((event) => event.type === 'update').length, 1);
  assert.equal(directory.revision, 1);

  // A later update re-delivers the change the flaky subscriber missed.
  const changedAgain = structuredClone(base);
  changedAgain.instances[0].endpoints[0].address = '10.0.0.9:0';
  changedAgain.instances[1].endpoints[0].address = '10.0.0.8:0';
  directory.update(changedAgain);

  const flakyUpdate = good.find((event) => event.type === 'update' && event.revision === 2);
  assert.ok(flakyUpdate);
  assert.deepEqual(
    flakyUpdate.changes.map((change) => [change.type, change.instanceId, change.endpointId]),
    [
      ['candidate-updated', 'a', 'a1'],
      ['candidate-updated', 'b', 'b1'],
    ],
  );
});

test('an instance reachable only through the new protocol is absent for legacy callers', () => {
  const document = {
    regions: {},
    instances: [
      {
        id: 'gamma',
        endpoints: [{ id: 'gamma-next', transport: 'next', address: 'tls://gamma' }],
      },
      {
        id: 'delta',
        endpoints: [{ id: 'delta-direct', transport: 'direct', address: '10.0.0.4:0' }],
      },
    ],
  };
  assert.deepEqual(
    project(document).instances.map((entry) => entry.instanceId),
    ['delta'],
  );
  assert.deepEqual(
    project(document, ['direct', 'next']).instances.map((entry) => entry.instanceId),
    ['delta', 'gamma'],
  );
});

test('subscribing without immediate delivery emits nothing until an update', () => {
  const directory = createDirectory({
    regions: {},
    instances: [{ id: 'a', endpoints: [{ id: 'a1', transport: 'direct', address: '10.0.0.1:0' }] }],
  });
  const events = [];
  directory.subscribe(['direct'], (event) => events.push(event), { immediate: false });
  assert.equal(events.length, 0);

  directory.update({
    regions: {},
    instances: [{ id: 'a', endpoints: [{ id: 'a1', transport: 'direct', address: '10.0.0.2:0' }] }],
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'update');
  assert.deepEqual(events[0].changes.map((change) => change.type), ['candidate-updated']);
});

test('a subscriber removed mid-delivery receives no further event', () => {
  const directory = createDirectory({
    regions: {},
    instances: [{ id: 'a', endpoints: [{ id: 'a1', transport: 'direct', address: '10.0.0.1:0' }] }],
  });
  const calls = [];
  let unsubscribeSecond = () => {};
  directory.subscribe(['direct'], () => {
    calls.push('first');
    unsubscribeSecond();
  });
  unsubscribeSecond = directory.subscribe(['direct'], () => calls.push('second'));

  directory.update({
    regions: {},
    instances: [{ id: 'a', endpoints: [{ id: 'a1', transport: 'direct', address: '10.0.0.2:0' }] }],
  });

  assert.deepEqual(
    calls,
    ['first', 'second', 'first'],
    'both got their snapshot; first removed the second before the update reached it',
  );
});

