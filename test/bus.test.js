import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ContractBus, BusConfigError } from '../src/index.js';

function step(id, from, to, extras = {}) {
  return { id, from, to, ...extras };
}

function busWith(steps) {
  return new ContractBus({ graph: { steps }, now: () => 1000 });
}

test('direct delivery when the subscriber already accepts the source version', () => {
  const bus = busWith([]);
  bus.subscribe({ id: 'direct', accepts: 'v1', requiredFields: ['orderId'] });
  const result = bus.publish({ version: 'v1', payload: { orderId: 'A-1', amount: 10 } });

  assert.equal(result.status, 'delivered');
  assert.equal(result.deliveries.length, 1);
  const delivery = result.deliveries[0];
  assert.equal(delivery.subscriberId, 'direct');
  assert.equal(delivery.targetVersion, 'v1');
  assert.deepEqual(delivery.path, []);
  assert.deepEqual(delivery.retainedFields, ['amount', 'orderId']);
  assert.deepEqual(delivery.message, { orderId: 'A-1', amount: 10 });
  assert.equal(result.timestamp, 1000);
});

test('single-step conversion is applied before delivery', () => {
  const bus = busWith([
    step(1, 'v1', 'v2', {
      cost: 2,
      retains: ['orderId', 'amount'],
      convert: (payload) => ({ ...payload, currency: 'EUR' }),
    }),
  ]);
  bus.subscribe({ id: 'v2-sub', accepts: 'v2', requiredFields: ['orderId'] });
  const result = bus.publish({ version: 'v1', payload: { orderId: 'A-2', amount: 5 } });

  assert.equal(result.deliveries.length, 1);
  assert.equal(result.deliveries[0].targetVersion, 'v2');
  assert.deepEqual(result.deliveries[0].message, { orderId: 'A-2', amount: 5, currency: 'EUR' });
  assert.deepEqual(result.deliveries[0].path.map((entry) => entry.id), [1]);
});

test('lowest cost wins over a shorter but costlier route', () => {
  // 2 -> 3 direct costs 10; 2 -> 9 -> 3 costs 2 + 3 = 5.
  const bus = busWith([
    step(5, 'v2', 'v3', { cost: 10, retains: ['x'] }),
    step(1, 'v2', 'v9', { cost: 2, retains: ['x'], convert: (p) => ({ ...p, nine: true }) }),
    step(2, 'v9', 'v3', { cost: 3, retains: ['x'], convert: (p) => ({ ...p, three: true }) }),
  ]);
  bus.subscribe({ id: 'cheap', accepts: 'v3', requiredFields: ['x'] });
  const result = bus.publish({ version: 'v2', payload: { x: 1 } });

  const [delivery] = result.deliveries;
  assert.deepEqual(delivery.path.map((entry) => entry.id), [1, 2]);
  assert.equal(delivery.path.reduce((sum, entry) => sum + entry.cost, 0), 5);
  assert.deepEqual(delivery.message, { x: 1, nine: true, three: true });
});

test('equal cost prefers fewer steps', () => {
  // v1 -> v3 direct (cost 4, 1 step) vs v1 -> v2 -> v3 (cost 2+2, 2 steps).
  const bus = busWith([
    step(1, 'v1', 'v2', { cost: 2, retains: ['x'] }),
    step(2, 'v2', 'v3', { cost: 2, retains: ['x'] }),
    step(9, 'v1', 'v3', { cost: 4, retains: ['x'] }),
  ]);
  bus.subscribe({ id: 'shortest', accepts: 'v3', requiredFields: ['x'] });
  const result = bus.publish({ version: 'v1', payload: { x: 1 } });
  assert.deepEqual(result.deliveries[0].path.map((entry) => entry.id), [9]);
});

test('equal cost and equal step count are broken by step id sequence', () => {
  const bus = busWith([
    step(7, 'v1', 'v2', { cost: 1, retains: ['x'] }),
    step(7 + 100, 'v3', 'v2', { cost: 1, retains: ['x'] }), // never relevant
    step(1, 'v1', 'v4', { cost: 1, retains: ['x'] }),
    step(2, 'v4', 'v2', { cost: 1, retains: ['x'] }),
    step(3, 'v1', 'v5', { cost: 1, retains: ['x'] }),
    step(4, 'v5', 'v2', { cost: 1, retains: ['x'] }),
  ]);
  bus.subscribe({ id: 'tie', accepts: 'v2', requiredFields: ['x'] });
  const result = bus.publish({ version: 'v1', payload: { x: 1 } });
  // [1,2] and [7] both cost 2; [7] has fewer steps, so [7] wins despite id 7.
  assert.deepEqual(result.deliveries[0].path.map((entry) => entry.id), [7]);
});

test('step-id tie-break decides between equal cost and equal step count', () => {
  const bus = busWith([
    step(8, 'v1', 'v3', { cost: 3, retains: ['x'] }),
    step(9, 'v1', 'v4', { cost: 1, retains: ['x'] }),
    step(10, 'v4', 'v3', { cost: 1, retains: ['x'] }),
    step(5, 'v1', 'v6', { cost: 1, retains: ['x'] }),
    step(6, 'v6', 'v3', { cost: 1, retains: ['x'] }),
  ]);
  bus.subscribe({ id: 'ids', accepts: 'v3', requiredFields: ['x'] });
  const result = bus.publish({ version: 'v1', payload: { x: 1 } });
  // [5,6] vs [9,10]: equal cost 2 and equal 2 steps -> lower first id wins.
  assert.deepEqual(result.deliveries[0].path.map((entry) => entry.id), [5, 6]);
  for (const delivery of result.deliveries) {
    assert.equal(delivery.path.reduce((sum, entry) => sum + entry.cost, 0), 2);
    assert.equal(delivery.message.x, 1);
  }
});

test('a cheap direct route that drops a required field loses to a qualified long route', () => {
  const bus = busWith([
    step(1, 'v1', 'v2', {
      cost: 1,
      retains: [], // drops every field, including the required one
      convert: () => ({ opaque: true }),
    }),
    step(2, 'v1', 'v3', { cost: 2, retains: ['orderId', 'amount'], convert: (p) => ({ ...p, step: 'a' }) }),
    step(3, 'v3', 'v2', { cost: 2, retains: ['orderId', 'amount'], convert: (p) => ({ ...p, step: 'b' }) }),
  ]);
  bus.subscribe({ id: 'needs-order', accepts: 'v2', requiredFields: ['orderId'] });
  const result = bus.publish({ version: 'v1', payload: { orderId: 'A-3', amount: 7 } });

  assert.equal(result.status, 'delivered');
  const [delivery] = result.deliveries;
  assert.deepEqual(delivery.path.map((entry) => entry.id), [2, 3]);
  assert.equal(delivery.path.reduce((sum, entry) => sum + entry.cost, 0), 4);
  assert.deepEqual(delivery.message, { orderId: 'A-3', amount: 7, step: 'b' });
  assert.equal(delivery.retainedFields.includes('orderId'), true);
});

test('different subscribers on one publication each get their own contract value', () => {
  const bus = busWith([
    step(1, 'v1', 'v2', { cost: 1, retains: ['orderId'], convert: (p) => ({ orderId: p.orderId, v: 2 }) }),
    step(2, 'v1', 'v3', {
      cost: 1,
      retains: ['orderId', 'amount'],
      convert: (p) => ({ orderId: p.orderId, amount: p.amount, v: 3 }),
    }),
  ]);
  bus.subscribe({ id: 'v2-plain', accepts: ['v1', 'v2'] });
  bus.subscribe({ id: 'v3-amount', accepts: 'v3', requiredFields: ['amount'] });
  const result = bus.publish({ version: 'v1', payload: { orderId: 'A-4', amount: 42 } });

  assert.equal(result.deliveries.length, 2);
  const plain = result.deliveries.find((entry) => entry.subscriberId === 'v2-plain');
  const amount = result.deliveries.find((entry) => entry.subscriberId === 'v3-amount');

  // v2-plain accepts v1 directly (cost 0) because it requires nothing.
  assert.equal(plain.targetVersion, 'v1');
  assert.deepEqual(plain.message, { orderId: 'A-4', amount: 42 });

  // v3-amount must keep amount, so it walks the qualified v3 route.
  assert.equal(amount.targetVersion, 'v3');
  assert.deepEqual(amount.message, { orderId: 'A-4', amount: 42, v: 3 });
  assert.deepEqual(amount.retainedFields, ['amount', 'orderId']);
});

test('conversion failure reports the stuck step and subscriber', () => {
  const bus = busWith([
    step(1, 'v1', 'v2', {
      cost: 1,
      retains: ['orderId'],
      convert: () => {
        throw new Error('downstream schema rejected the payload');
      },
    }),
  ]);
  bus.subscribe({ id: 'stuck', accepts: 'v2', requiredFields: ['orderId'] });
  const result = bus.publish({ version: 'v1', payload: { orderId: 'A-5' } });

  assert.equal(result.status, 'failed');
  assert.equal(result.deliveries.length, 0);
  const [failure] = result.failures;
  assert.equal(failure.type, 'conversion');
  assert.equal(failure.subscriberId, 'stuck');
  assert.equal(failure.stepId, 1);
  assert.equal(failure.stepIndex, 0);
  assert.equal(failure.from, 'v1');
  assert.equal(failure.to, 'v2');
  assert.equal(failure.message, 'downstream schema rejected the payload');
  assert.deepEqual(failure.path.map((entry) => entry.id), [1]);
  // The original publication is preserved for a retry.
  assert.deepEqual(result.publication.payload, { orderId: 'A-5' });
});

test('a conversion that silently drops a required field is reported as a stuck step', () => {
  const bus = busWith([
    step(1, 'v1', 'v2', {
      cost: 1,
      retains: ['orderId'], // declared, but the implementation lies
      convert: () => ({ other: true }),
    }),
    step(2, 'v1', 'v3', { cost: 5, retains: ['orderId'] }),
  ]);
  bus.subscribe({ id: 'lied-to', accepts: 'v2', requiredFields: ['orderId'] });
  const result = bus.publish({ version: 'v1', payload: { orderId: 'A-6' } });

  assert.equal(result.status, 'failed');
  const [failure] = result.failures;
  assert.equal(failure.type, 'conversion');
  assert.equal(failure.stepId, 1);
  assert.match(failure.message, /dropped required field "orderId"/);
});

test('a required field absent from the source payload is reported as unroutable', () => {
  const bus = busWith([step(1, 'v1', 'v2', { cost: 1, retains: ['orderId'] })]);
  bus.subscribe({ id: 'wants-missing', accepts: 'v2', requiredFields: ['orderId'] });
  const result = bus.publish({ version: 'v1', payload: { amount: 3 } });

  assert.equal(result.status, 'failed');
  const [failure] = result.failures;
  assert.equal(failure.type, 'unroutable');
  assert.deepEqual(failure.missingSourceFields, ['orderId']);
  assert.equal(failure.subscriberId, 'wants-missing');
});

test('must-deliver failure holds every branch of the publication', () => {
  const observations = [];
  const bus = busWith([
    step(1, 'v1', 'v2', { cost: 1, retains: ['orderId'] }),
    step(2, 'v1', 'v3', {
      cost: 1,
      retains: ['orderId'],
      convert: () => {
        throw new Error('v3 converter exploded');
      },
    }),
  ]);
  bus.subscribe({
    id: 'ok-branch',
    accepts: 'v2',
    requiredFields: ['orderId'],
    handler: (message) => observations.push(['ok-branch', message]),
  });
  bus.subscribe({
    id: 'critical-branch',
    accepts: 'v3',
    requiredFields: ['orderId'],
    mustDeliver: true,
    handler: (message) => observations.push(['critical-branch', message]),
  });

  const result = bus.publish({ version: 'v1', payload: { orderId: 'A-7' } });

  assert.equal(result.status, 'pending');
  assert.equal(result.deliveries.length, 0, 'no branch may be delivered');
  assert.deepEqual(observations, [], 'no handler may run');
  assert.equal(result.heldBranches.length, 2);
  assert.equal(result.heldBranches.find((b) => b.subscriberId === 'ok-branch').state, 'held');
  assert.equal(result.heldBranches.find((b) => b.subscriberId === 'critical-branch').state, 'failed');
  assert.deepEqual(result.pending.failedSubscriberIds, ['critical-branch']);
  assert.equal(result.pending.reason, 'must-deliver-branch-failed');
  assert.deepEqual(result.pending.retryPublication.payload, { orderId: 'A-7' });
  assert.equal(result.pending.retryPublication.version, 'v1');

  const failure = result.failures.find((entry) => entry.subscriberId === 'critical-branch');
  assert.equal(failure.stepId, 2);
  assert.match(failure.message, /v3 converter exploded/);
});

test('republishing the pending publication delivers once the cause is fixed', () => {
  let shouldFail = true;
  const bus = busWith([
    step(1, 'v1', 'v2', { cost: 1, retains: ['orderId'] }),
    step(2, 'v1', 'v3', {
      cost: 1,
      retains: ['orderId'],
      convert: (p) => {
        if (shouldFail) throw new Error('temporarily unavailable');
        return { ...p, v: 3 };
      },
    }),
  ]);
  bus.subscribe({ id: 'plain', accepts: 'v2', requiredFields: ['orderId'] });
  bus.subscribe({ id: 'critical', accepts: 'v3', requiredFields: ['orderId'], mustDeliver: true });

  const first = bus.publish({ version: 'v1', payload: { orderId: 'A-8' } });
  assert.equal(first.status, 'pending');

  shouldFail = false;
  const retry = bus.publish(first.pending.retryPublication);
  assert.equal(retry.status, 'delivered', 'retry keeps the publication id');
  assert.equal(retry.id, first.pending.retryPublication.id);
  assert.equal(retry.deliveries.length, 2);
});

test('a non-must-deliver failure does not hold the other branches', () => {
  const bus = busWith([
    step(1, 'v1', 'v2', { cost: 1, retains: ['orderId'] }),
    step(2, 'v1', 'v3', {
      cost: 1,
      retains: ['orderId'],
      convert: () => {
        throw new Error('optional branch failed');
      },
    }),
  ]);
  bus.subscribe({ id: 'good', accepts: 'v2', requiredFields: ['orderId'] });
  bus.subscribe({ id: 'optional-bad', accepts: 'v3', requiredFields: ['orderId'] });

  const result = bus.publish({ version: 'v1', payload: { orderId: 'A-9' } });
  assert.equal(result.status, 'partial');
  assert.equal(result.deliveries.length, 1);
  assert.equal(result.deliveries[0].subscriberId, 'good');
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].subscriberId, 'optional-bad');
});

test('a publication reads one frozen graph even if the graph is swapped mid-publish', () => {
  const calls = [];
  let bus;
  const originalSteps = [
    step(1, 'v1', 'v2', {
      cost: 1,
      retains: ['x'],
      convert: (p) => {
        calls.push('original');
        return { ...p, from: 'original' };
      },
    }),
  ];
  bus = new ContractBus({ graph: { steps: originalSteps }, now: () => 2000 });

  bus.subscribe({
    id: 'swapper',
    accepts: 'v2',
    requiredFields: ['x'],
    handler: () => {
      // Swapping the graph while the publication is being processed must not
      // affect this publication; it was snapshotted at publish() entry.
      bus.updateGraph([
        step(2, 'v1', 'v2', {
          cost: 1,
          retains: ['x'],
          convert: (p) => ({ ...p, from: 'replacement' }),
        }),
      ]);
    },
  });
  bus.subscribe({ id: 'second', accepts: 'v2', requiredFields: ['x'] });

  const result = bus.publish({ version: 'v1', payload: { x: 1 } });
  // Each branch runs its own conversion, but both must use the graph captured
  // at publish() entry; the swapped-in step must never run.
  assert.deepEqual(calls, ['original', 'original']);
  assert.equal(result.deliveries.length, 2);
  for (const delivery of result.deliveries) {
    assert.deepEqual(delivery.path.map((entry) => entry.id), [1]);
    assert.equal(delivery.message.from, 'original');
  }
  // The next publication sees the replacement graph.
  const nextOne = bus.publish({ version: 'v1', payload: { x: 2 } });
  for (const delivery of nextOne.deliveries) {
    assert.deepEqual(delivery.path.map((entry) => entry.id), [2]);
    assert.equal(delivery.message.from, 'replacement');
  }
});

test('source payload mutation after publish does not change adapted messages', () => {
  const bus = new ContractBus({
    graph: {
      steps: [step(1, 'v1', 'v2', { cost: 1, retains: ['x'], convert: (p) => ({ ...p, y: 2 }) })],
    },
    now: () => 1,
  });
  const payload = { x: 1 };
  bus.subscribe({ id: 'a', accepts: 'v2', requiredFields: ['x'] });
  const result = bus.publish({ version: 'v1', payload });
  payload.x = 999;

  assert.deepEqual(result.deliveries[0].message, { x: 1, y: 2 });
  assert.deepEqual(result.publication.payload, { x: 1 });
  assert.ok(Object.isFrozen(result.publication.payload), 'retry snapshot is frozen');
  assert.ok(!Object.isFrozen(payload), "the caller's own object is not touched");
  assert.deepEqual(payload, { x: 999 });
});

test('unroutable subscription lists no deliveries and reports its failure', () => {
  const bus = busWith([step(1, 'v1', 'v2', { cost: 1, retains: ['x'] })]);
  bus.subscribe({ id: 'unreachable', accepts: 'v7' });
  const result = bus.publish({ version: 'v1', payload: { x: 1 } });

  assert.equal(result.status, 'failed');
  const [failure] = result.failures;
  assert.equal(failure.type, 'unroutable');
  assert.equal(failure.subscriberId, 'unreachable');
  assert.match(failure.message, /no qualified conversion path/);
});

test('config validation rejects negative cost, duplicate ids and malformed contracts', () => {
  assert.throws(() => busWith([step(1, 'v1', 'v2', { cost: -1 })]), BusConfigError);
  assert.throws(
    () => busWith([step(1, 'v1', 'v2'), step(1, 'v1', 'v3')]),
    BusConfigError,
  );
  assert.throws(() => busWith([step(-1, 'v1', 'v2')]), BusConfigError);
  assert.throws(() => busWith([step(1, 'v1', 'v2')]).subscribe({ accepts: 'v2', id: '' }), BusConfigError);
  assert.throws(
    () => busWith([step(1, 'v1', 'v2')]).subscribe({ accepts: [] }),
    BusConfigError,
  );
});

test('subscription is copied, so later contract mutation has no effect', () => {
  const contract = { id: 'frozen', accepts: ['v2'], requiredFields: ['x'] };
  const bus = busWith([step(1, 'v1', 'v2', { cost: 1, retains: ['x'] })]);
  bus.subscribe(contract);
  contract.accepts.push('v1');
  contract.requiredFields.push('missing');

  const result = bus.publish({ version: 'v1', payload: { x: 1 } });
  assert.equal(result.deliveries[0].targetVersion, 'v2');
  assert.deepEqual(result.deliveries[0].meta.requiredFields, ['x']);
});

test('unsubscribe stops future deliveries', () => {
  const bus = busWith([]);
  const handle = bus.subscribe({ id: 'leaving', accepts: 'v1' });
  assert.equal(handle.unsubscribe(), true);
  assert.equal(handle.unsubscribe(), false);
  const result = bus.publish({ version: 'v1', payload: { a: 1 } });
  assert.deepEqual(result.deliveries, []);
});

test('a handler throwing marks the delivery failed without rerunning others', () => {
  const bus = busWith([]);
  bus.subscribe({ id: 'a', accepts: 'v1', handler: () => 'ok' });
  bus.subscribe({
    id: 'b',
    accepts: 'v1',
    handler: () => {
      throw new Error('handler blew up');
    },
  });
  const result = bus.publish({ version: 'v1', payload: { a: 1 } });
  assert.equal(result.status, 'partial');
  assert.equal(result.deliveries.length, 1);
  const [failure] = result.failures;
  assert.equal(failure.type, 'handler');
  assert.equal(failure.subscriberId, 'b');
});
