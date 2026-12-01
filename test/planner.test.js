import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BusConfigError, compareKeys, ContractBus, findBestPath, normalizeGraph } from '../src/index.js';

function graphOf(steps) {
  return normalizeGraph({ steps });
}

function plan(steps, options) {
  return findBestPath(graphOf(steps), options);
}

test('no path is produced when the target version is unreachable', () => {
  const result = plan(
    [{ id: 1, from: 'v1', to: 'v2', cost: 1, retains: ['x'] }],
    { from: 'v1', accepts: ['v9'], requiredFields: ['x'], sourceFields: new Set(['x']) },
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'no_qualified_path');
});

test('a zero-step path wins when the source version is accepted', () => {
  const result = plan(
    [{ id: 1, from: 'v1', to: 'v2', cost: 1, retains: ['x'] }],
    { from: 'v1', accepts: ['v2', 'v1'], requiredFields: ['x'], sourceFields: new Set(['x']) },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.path.stepIds, []);
  assert.equal(result.path.cost, 0);
  assert.equal(result.path.targetVersion, 'v1');
});

test('cheapest acceptable version is chosen across multiple accepted targets', () => {
  const result = plan(
    [
      { id: 1, from: 'v1', to: 'v2', cost: 4, retains: ['x'] },
      { id: 2, from: 'v1', to: 'v3', cost: 2, retains: ['x'] },
    ],
    { from: 'v1', accepts: ['v2', 'v3'], requiredFields: [], sourceFields: new Set(['x']) },
  );
  assert.equal(result.path.targetVersion, 'v3');
  assert.deepEqual(result.path.stepIds, [2]);
});

test('unqualified steps are pruned even when they are the only route to a target', () => {
  const result = plan(
    [{ id: 1, from: 'v1', to: 'v2', cost: 1, retains: [] }],
    { from: 'v1', accepts: ['v2'], requiredFields: ['x'], sourceFields: new Set(['x']) },
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'no_qualified_path');
});

test('a required field missing at the source is refused before searching', () => {
  const result = plan(
    [{ id: 1, from: 'v1', to: 'v2', cost: 1, retains: ['x', 'y'] }],
    { from: 'v1', accepts: ['v2'], requiredFields: ['y'], sourceFields: new Set(['x']) },
  );
  assert.equal(result.ok, false);
  assert.deepEqual(result.missingSourceFields, ['y']);
});

test('zero-cost cycles terminate and never beat a shorter qualified path', () => {
  const result = plan(
    [
      { id: 1, from: 'v1', to: 'v2', cost: 0, retains: ['x'] },
      { id: 2, from: 'v2', to: 'v1', cost: 0, retains: ['x'] },
      { id: 3, from: 'v2', to: 'v3', cost: 1, retains: ['x'] },
      { id: 4, from: 'v1', to: 'v3', cost: 1, retains: ['x'] },
    ],
    { from: 'v1', accepts: ['v3'], requiredFields: ['x'], sourceFields: new Set(['x']) },
  );
  assert.equal(result.ok, true);
  // Both [4] (cost 1, 1 step) and [1,3] (cost 1, 2 steps) reach v3, while the
  // zero-cost cycle v1->v2->v1 can never help. Equal cost -> fewer steps wins.
  assert.deepEqual(result.path.stepIds, [4]);
  assert.equal(result.path.cost, 1);
  assert.equal(result.path.stepCount, 1);
});

test('retainedFields records the intersection of all steps against the source', () => {
  const result = plan(
    [
      { id: 1, from: 'v1', to: 'v2', cost: 1, retains: ['a', 'b', 'c'] },
      { id: 2, from: 'v2', to: 'v3', cost: 1, retains: ['a', 'b'] },
    ],
    { from: 'v1', accepts: ['v3'], requiredFields: ['a'], sourceFields: new Set(['a', 'b', 'd']) },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.path.retainedFields, ['a', 'b']);
});

test('compareKeys orders by cost, then step count, then step ids', () => {
  const cheaper = { cost: 1, stepCount: 5, stepIds: [9, 9, 9, 9, 9] };
  const pricier = { cost: 2, stepCount: 1, stepIds: [1] };
  assert.ok(compareKeys(cheaper, pricier) < 0);

  const fewer = { cost: 2, stepCount: 1, stepIds: [9] };
  const more = { cost: 2, stepCount: 2, stepIds: [1, 2] };
  assert.ok(compareKeys(fewer, more) < 0);

  const low = { cost: 2, stepCount: 2, stepIds: [1, 5] };
  const high = { cost: 2, stepCount: 2, stepIds: [1, 6] };
  assert.ok(compareKeys(low, high) < 0);

  const prefix = { cost: 2, stepCount: 1, stepIds: [1] };
  const longer = { cost: 2, stepCount: 2, stepIds: [1, 0] };
  assert.ok(compareKeys(prefix, longer) < 0, 'a proper prefix sorts first');
});

test('graph validation rejects unknown shapes and non-finite cost', () => {
  assert.throws(() => normalizeGraph({ steps: [{ id: 1, from: 'v1', to: 'v2', cost: Infinity }] }), BusConfigError);
  assert.throws(() => normalizeGraph({ steps: [{ id: 1, from: 'v1', to: 'v2', retains: [3] }] }), BusConfigError);
  assert.throws(() => normalizeGraph({ steps: [{ id: 1.5, from: 'v1', to: 'v2' }] }), BusConfigError);
  assert.throws(() => normalizeGraph({ steps: 'nope' }), BusConfigError);
  assert.throws(() => normalizeGraph(42), BusConfigError);
  assert.throws(
    () => normalizeGraph({ steps: [{ id: 1, from: 'v1', to: 'v2', convert: 'nope' }] }),
    BusConfigError,
  );
});

test('a bare step array is accepted as a graph', () => {
  const graph = normalizeGraph([{ id: 1, from: 'v1', to: 'v2', cost: 1 }]);
  assert.deepEqual(graph.nodes, ['v1', 'v2']);
  const bus = new ContractBus({ graph, now: () => 5 });
  bus.subscribe({ id: 's', accepts: 'v2' });
  const result = bus.publish({ version: 'v1', payload: { a: 1 } });
  assert.equal(result.deliveries[0].targetVersion, 'v2');
});

test('the clock adapter controls timestamps and the id factory controls ids', () => {
  let tick = 0;
  const bus = new ContractBus({
    now: () => {
      tick += 1;
      return 100 + tick;
    },
    idFactory: (seq) => `msg-${seq}`,
  });
  bus.subscribe({ id: 's', accepts: 'v1' });

  const first = bus.publish({ version: 'v1', payload: { a: 1 } });
  const second = bus.publish({ version: 'v1', payload: { a: 2 } });

  assert.equal(first.id, 'msg-1');
  assert.equal(first.timestamp, 101);
  assert.equal(second.id, 'msg-2');
  assert.equal(second.timestamp, 102);
  assert.equal(first.deliveries[0].meta.publicationId, 'msg-1');
});

test('a caller-supplied publication id is kept, and the seq still advances', () => {
  const bus = new ContractBus({ idFactory: (seq) => `auto-${seq}` });
  bus.subscribe({ id: 's', accepts: 'v1' });

  const named = bus.publish({ id: 'external-1', version: 'v1', payload: { a: 1 } });
  assert.equal(named.id, 'external-1');

  const auto = bus.publish({ version: 'v1', payload: { a: 2 } });
  assert.equal(auto.id, 'auto-2', 'sequence counts the named publication too');
});

test('conversion failures partway along a multi-step path report the exact step', () => {
  const bus = new ContractBus({
    graph: {
      steps: [
        { id: 1, from: 'v1', to: 'v2', cost: 1, retains: ['x'], convert: (p) => ({ ...p, stage: 1 }) },
        {
          id: 2,
          from: 'v2',
          to: 'v3',
          cost: 1,
          retains: ['x'],
          convert: () => {
            throw new Error('step 2 refused');
          },
        },
      ],
    },
  });
  bus.subscribe({ id: 'deep', accepts: 'v3', requiredFields: ['x'] });
  const result = bus.publish({ version: 'v1', payload: { x: 1 } });

  const [failure] = result.failures;
  assert.equal(failure.type, 'conversion');
  assert.equal(failure.stepId, 2);
  assert.equal(failure.stepIndex, 1);
  assert.deepEqual(failure.path.map((entry) => entry.id), [1, 2]);
  assert.equal(failure.message, 'step 2 refused');
});

test('a mid-path failure on a must-deliver branch holds the whole publication', () => {
  const seen = [];
  const failing = new ContractBus({
    graph: {
      steps: [
        { id: 1, from: 'v1', to: 'v2', cost: 1, retains: ['x'], convert: (p) => ({ ...p, v: 2 }) },
        {
          id: 2,
          from: 'v2',
          to: 'v3',
          cost: 1,
          retains: ['x'],
          convert: () => {
            throw new Error('cannot reach v3');
          },
        },
      ],
    },
  });
  failing.subscribe({ id: 'healthy', accepts: ['v1', 'v2'], handler: (m) => seen.push(m) });
  failing.subscribe({ id: 'critical', accepts: 'v3', mustDeliver: true, handler: (m) => seen.push(m) });

  const result = failing.publish({ version: 'v1', payload: { x: 1 } });
  assert.equal(result.status, 'pending');
  assert.equal(result.heldBranches.length, 2);
  assert.equal(
    result.heldBranches.find((entry) => entry.subscriberId === 'healthy').state,
    'held',
  );
  const criticalFailure = result.failures.find((entry) => entry.subscriberId === 'critical');
  assert.equal(criticalFailure.stepIndex, 1);
  assert.equal(criticalFailure.stepId, 2);
  assert.deepEqual(seen, []);
});

test('a handler receives the adapted payload plus delivery metadata', () => {
  const received = [];
  const bus = new ContractBus({
    graph: {
      steps: [
        { id: 1, from: 'v1', to: 'v2', cost: 1, retains: ['x', 'tag'], convert: (p, ctx) => ({ ...p, seenBy: ctx.stepId }) },
      ],
    },
    now: () => 77,
  });
  bus.subscribe({
    id: 'listener',
    accepts: 'v2',
    requiredFields: ['tag'],
    handler: (message, meta) => received.push({ message, meta }),
  });
  bus.publish({ version: 'v1', payload: { x: 1, tag: 't' }, headers: { traceId: 'abc' } });

  assert.equal(received.length, 1);
  assert.deepEqual(received[0].message, { x: 1, tag: 't', seenBy: 1 });
  assert.equal(received[0].meta.sourceVersion, 'v1');
  assert.equal(received[0].meta.targetVersion, 'v2');
  assert.deepEqual(received[0].meta.requiredFields, ['tag']);
  assert.deepEqual(received[0].meta.path.map((entry) => entry.id), [1]);
  assert.equal(received[0].meta.timestamp, 77);
  assert.deepEqual(received[0].meta.headers, { traceId: 'abc' });
});

test('a publish with no subscribers still returns a publication record', () => {
  const bus = new ContractBus({ now: () => 9 });
  const result = bus.publish({ version: 'v1', payload: { a: 1 } });
  assert.equal(result.status, 'delivered');
  assert.deepEqual(result.deliveries, []);
  assert.equal(result.timestamp, 9);
});

test('invalid publications throw synchronously', () => {
  const bus = new ContractBus();
  assert.throws(() => bus.publish(null), BusConfigError);
  assert.throws(() => bus.publish({ version: '', payload: {} }), BusConfigError);
  assert.throws(() => bus.publish({ version: 'v1', payload: [1] }), BusConfigError);
  assert.throws(() => bus.publish({ version: 'v1', payload: {}, headers: [] }), BusConfigError);
  assert.throws(() => bus.publish({ id: 7, version: 'v1', payload: {} }), BusConfigError);
});

test('a conversion that returns a non-object or a promise is reported as stuck', () => {
  const bus = new ContractBus({
    graph: {
      steps: [
        { id: 1, from: 'v1', to: 'v2', cost: 1, retains: ['x'], convert: () => 'a string' },
      ],
    },
  });
  bus.subscribe({ id: 'typed', accepts: 'v2', requiredFields: ['x'] });
  const result = bus.publish({ version: 'v1', payload: { x: 1 } });
  assert.equal(result.status, 'failed');
  assert.equal(result.failures[0].type, 'conversion');
  assert.match(result.failures[0].message, /plain object/);

  const asyncBus = new ContractBus({
    graph: {
      steps: [{ id: 1, from: 'v1', to: 'v2', cost: 1, retains: ['x'], convert: async (p) => p }],
    },
  });
  asyncBus.subscribe({ id: 'async', accepts: 'v2', requiredFields: ['x'] });
  const asyncResult = asyncBus.publish({ version: 'v1', payload: { x: 1 } });
  assert.equal(asyncResult.status, 'failed');
  assert.match(asyncResult.failures[0].message, /promise/);
});

test('a mutation-style conversion (returns undefined) is honoured', () => {
  const bus = new ContractBus({
    graph: {
      steps: [
        {
          id: 1,
          from: 'v1',
          to: 'v2',
          cost: 1,
          retains: ['x'],
          convert: (payload) => {
            payload.stamped = true;
            // returns undefined on purpose
          },
        },
      ],
    },
  });
  bus.subscribe({ id: 'mutator', accepts: 'v2', requiredFields: ['x'] });
  const result = bus.publish({ version: 'v1', payload: { x: 1 } });
  assert.deepEqual(result.deliveries[0].message, { x: 1, stamped: true });
});

test('describeGraph never exposes conversion functions', () => {
  const bus = new ContractBus({
    graph: { steps: [{ id: 1, from: 'v1', to: 'v2', cost: 2, retains: ['x'], convert: (p) => p }] },
  });
  const description = bus.describeGraph();
  assert.deepEqual(description.steps, [
    { id: 1, from: 'v1', to: 'v2', cost: 2, retains: ['x'], label: null },
  ]);
  assert.equal(typeof description.steps[0].convert, 'undefined');
  assert.ok(Object.isFrozen(description));
  assert.ok(Object.isFrozen(description.steps[0]));
  // The live graph keeps the conversion for actual delivery.
  bus.subscribe({ id: 's', accepts: 'v2' });
  const result = bus.publish({ version: 'v1', payload: { x: 1 } });
  assert.equal(result.status, 'delivered');
});

test('auto-generated subscription ids do not collide after unsubscribe', () => {
  const bus = new ContractBus({ now: () => 1 });
  const first = bus.subscribe({ accepts: 'v1' });
  const second = bus.subscribe({ accepts: 'v1' });
  assert.equal(first.id, 'sub-1');
  assert.equal(second.id, 'sub-2');

  // Removing the first leaves one live subscription; the next auto id must
  // skip over "sub-2", which is still in use.
  first.unsubscribe();
  const third = bus.subscribe({ accepts: 'v1' });
  assert.equal(third.id, 'sub-3');
  assert.equal(new Set(bus.listSubscriptions().map((s) => s.id)).size, 2);
});

test('duplicate subscription ids are rejected', () => {
  const bus = new ContractBus();
  bus.subscribe({ id: 'dup', accepts: 'v1' });
  assert.throws(() => bus.subscribe({ id: 'dup', accepts: 'v1' }), BusConfigError);
});

test('one cheap direct route serves some subscribers while a longer qualified route serves another', () => {
  const bus = new ContractBus({
    graph: {
      steps: [
        // Cheapest route to v2, but it deliberately drops `receipt`.
        {
          id: 1,
          from: 'v1',
          to: 'v2',
          cost: 1,
          retains: ['orderId'],
          convert: (p) => ({ orderId: p.orderId, lean: true }),
        },
        // Longer, pricier route to v2 that keeps `receipt`.
        { id: 2, from: 'v1', to: 'v3', cost: 2, retains: ['orderId', 'receipt'] },
        {
          id: 3,
          from: 'v3',
          to: 'v2',
          cost: 2,
          retains: ['orderId', 'receipt'],
          convert: (p) => ({ ...p, routed: 'long' }),
        },
      ],
    },
  });

  bus.subscribe({ id: 'needs-receipt', accepts: 'v2', requiredFields: ['receipt'] });
  bus.subscribe({ id: 'only-order-id', accepts: 'v2', requiredFields: ['orderId'] });
  bus.subscribe({ id: 'happy-raw', accepts: 'v1' });

  const result = bus.publish({
    version: 'v1',
    payload: { orderId: 'ORD-7', receipt: 'RCPT-7', noise: 'n' },
  });

  const byId = (id) => result.deliveries.find((d) => d.subscriberId === id);

  // The cheap direct route cannot satisfy `receipt`, so this subscriber really
  // receives the qualified long-path product.
  const needsReceipt = byId('needs-receipt');
  assert.deepEqual(needsReceipt.path.map((entry) => entry.id), [2, 3]);
  assert.equal(needsReceipt.path.reduce((sum, entry) => sum + entry.cost, 0), 4);
  assert.deepEqual(needsReceipt.message, {
    orderId: 'ORD-7',
    receipt: 'RCPT-7',
    noise: 'n',
    routed: 'long',
  });

  // The other subscriber is fine with the cheap direct route (only needs orderId).
  const onlyOrderId = byId('only-order-id');
  assert.deepEqual(onlyOrderId.path.map((entry) => entry.id), [1]);
  assert.deepEqual(onlyOrderId.message, { orderId: 'ORD-7', lean: true });

  // An already-accepting subscriber takes the untouched source.
  const raw = byId('happy-raw');
  assert.deepEqual(raw.path, []);
  assert.deepEqual(raw.message, { orderId: 'ORD-7', receipt: 'RCPT-7', noise: 'n' });

  assert.equal(result.status, 'delivered');
});

test('the clone adapter is used to isolate payloads between branches', () => {
  const cloneCalls = [];
  const bus = new ContractBus({
    clone: (value) => {
      cloneCalls.push(typeof value);
      return structuredClone(value);
    },
    graph: {
      steps: [
        {
          id: 1,
          from: 'v1',
          to: 'v2',
          cost: 1,
          retains: ['x'],
          convert: (payload) => {
            payload.touched = true;
            return payload;
          },
        },
      ],
    },
  });
  bus.subscribe({ id: 'a', accepts: 'v2', requiredFields: ['x'] });
  bus.subscribe({ id: 'b', accepts: 'v2', requiredFields: ['x'] });
  const result = bus.publish({ version: 'v1', payload: { x: 1 } });

  // One clone for the source snapshot plus one per branch.
  assert.ok(cloneCalls.length >= 3);
  assert.deepEqual(result.deliveries[0].message, { x: 1, touched: true });
  assert.deepEqual(result.deliveries[1].message, { x: 1, touched: true });
  assert.deepEqual(result.publication.payload, { x: 1 });
});

test('a subscriber without a handler still gets a delivery record', () => {
  const bus = new ContractBus({ graph: { steps: [{ id: 1, from: 'v1', to: 'v2', cost: 1, retains: ['x'] }] } });
  bus.subscribe({ id: 'no-handler', accepts: 'v2', requiredFields: ['x'] });
  const result = bus.publish({ version: 'v1', payload: { x: 1 } });
  assert.equal(result.deliveries.length, 1);
  assert.equal(result.deliveries[0].message.x, 1);
});

test('an unroutable must-deliver subscription also holds the publication', () => {
  const seen = [];
  const bus = new ContractBus({
    graph: { steps: [{ id: 1, from: 'v1', to: 'v2', cost: 1, retains: ['x'] }] },
  });
  bus.subscribe({ id: 'fine', accepts: 'v2', requiredFields: ['x'], handler: (m) => seen.push(m) });
  bus.subscribe({ id: 'must', accepts: 'v9', mustDeliver: true, handler: (m) => seen.push(m) });

  const result = bus.publish({ version: 'v1', payload: { x: 1 } });
  assert.equal(result.status, 'pending');
  assert.deepEqual(seen, []);
  assert.equal(result.failures[0].type, 'unroutable');
  assert.equal(result.failures[0].subscriberId, 'must');
  assert.deepEqual(result.pending.failedSubscriberIds, ['must']);
  assert.equal(result.heldBranches.length, 2);
});

test('the pending retry snapshot preserves id, headers and payload', () => {
  const bus = new ContractBus({
    graph: {
      steps: [
        {
          id: 1,
          from: 'v1',
          to: 'v2',
          cost: 1,
          retains: ['x'],
          convert: () => {
            throw new Error('nope');
          },
        },
      ],
    },
  });
  bus.subscribe({ id: 'must', accepts: 'v2', requiredFields: ['x'], mustDeliver: true });
  const result = bus.publish({
    id: 'fixed-id',
    version: 'v1',
    payload: { x: 1, nested: { deep: true } },
    headers: { traceId: 'tr-1' },
  });

  const retry = result.pending.retryPublication;
  assert.equal(retry.id, 'fixed-id');
  assert.equal(retry.version, 'v1');
  assert.deepEqual(retry.payload, { x: 1, nested: { deep: true } });
  assert.deepEqual(retry.headers, { traceId: 'tr-1' });
  assert.ok(Object.isFrozen(retry.payload.nested), 'nested snapshot is deeply frozen');
  assert.ok(Object.isFrozen(retry.headers));
});
