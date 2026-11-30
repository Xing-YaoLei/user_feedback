import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  Router,
  RouterError,
  compileTopology,
  parseRoutingKey,
  routeOnTopology,
  traverseNormal,
} from '../src/index.ts';
import type { TopologyInput } from '../src/index.ts';

function targets(result: ReturnType<typeof routeOnTopology>) {
  return result.targets.map((target) => ({ queue: target.queue, bindingPath: [...target.bindingPath] }));
}

/**
 * The acceptance graph.
 *
 * `inlet` starts the walk with key `raw`. Its only edge leads to `relay`,
 * matching `raw`. `relay` cannot deliver under `raw`; its back edge to
 * `inlet` matches `raw` and rewrites the key to `ready`. `inlet` now forwards
 * `ready` to `relay`, whose second visit (same exchange, different key)
 * reaches `q-ready`. `relay`'s `ready` back edge lands on `inlet` with `ready`
 * again — the same (exchange, key) state — so the walk ends.
 */
function acceptanceTopology(): TopologyInput {
  return {
    exchanges: [
      { name: 'inlet', kind: 'direct' },
      { name: 'relay', kind: 'direct' },
      { name: 'unused', kind: 'fanout' },
    ],
    queues: [{ name: 'q-raw' }, { name: 'q-ready' }],
    bindings: [
      // Forward edge: `raw` in, `raw` on to relay.
      { id: 'e1', source: 'inlet', destination: 'relay', destinationKind: 'exchange', routingKey: 'raw' },
      // Back edge: matches `raw`, hands `ready` to inlet.
      {
        id: 'e2',
        source: 'relay',
        destination: 'inlet',
        destinationKind: 'exchange',
        routingKey: 'raw',
        destinationRoutingKey: 'ready',
      },
      // The second visit to relay arrives with `ready` and finds this edge.
      { id: 'e3', source: 'inlet', destination: 'relay', destinationKind: 'exchange', routingKey: 'ready' },
      // Queue exit for the rewritten key.
      { id: 'e4', source: 'relay', destination: 'q-ready', destinationKind: 'queue', routingKey: 'ready' },
      // Back edge for `ready`: arrives at inlet with `ready`, which was
      // already expanded, so traversal stops instead of looping.
      { id: 'e5', source: 'relay', destination: 'inlet', destinationKind: 'exchange', routingKey: 'ready' },
    ],
  };
}

test('acceptance: a back edge rewrites raw to ready and the second visit hits a queue', () => {
  const topology = compileTopology(acceptanceTopology());
  const result = routeOnTopology(topology, { exchange: 'inlet', routingKey: 'raw' });

  assert.equal(result.routable, true);
  assert.equal(result.resolvedFrom, 'inlet');
  assert.deepEqual(result.alternates, []);
  assert.deepEqual(targets(result), [{ queue: 'q-ready', bindingPath: ['e1', 'e2', 'e3', 'e4'] }]);
});

test('acceptance: traversal is finite and the repeated (exchange, key) state is not re-expanded', () => {
  const topology = compileTopology(acceptanceTopology());
  const traversal = traverseNormal(topology, 'inlet', parseRoutingKey('raw'));

  // inlet/raw, relay/raw, inlet/ready, relay/ready — four distinct states.
  assert.equal(traversal.stats.exchangesExpanded, 4);
  assert.deepEqual([...traversal.queues.keys()], ['q-ready']);
});

test('the edge is matched with the arriving key, then the rewritten key is passed on', () => {
  const topology = compileTopology({
    exchanges: [{ name: 'src', kind: 'direct' }, { name: 'dst', kind: 'direct' }],
    queues: [{ name: 'q' }],
    bindings: [
      // Matches only `raw`; delivers `ready` downstream.
      {
        id: 'b1',
        source: 'src',
        destination: 'dst',
        destinationKind: 'exchange',
        routingKey: 'raw',
        destinationRoutingKey: 'ready',
      },
      { id: 'b2', source: 'dst', destination: 'q', destinationKind: 'queue', routingKey: 'ready' },
    ],
  });

  // Publishing `ready` must NOT traverse b1: the edge is matched against the
  // arriving key, never the rewritten one.
  assert.deepEqual(routeOnTopology(topology, { exchange: 'src', routingKey: 'ready' }).targets, []);
  // Publishing `raw` traverses b1, and b2 sees `ready`.
  const hit = routeOnTopology(topology, { exchange: 'src', routingKey: 'raw' });
  assert.deepEqual(targets(hit), [{ queue: 'q', bindingPath: ['b1', 'b2'] }]);
});

test('a rewrite applies before the destination exchange is evaluated', () => {
  const topology = compileTopology({
    exchanges: [
      { name: 'src', kind: 'fanout' },
      { name: 'dst', kind: 'topic' },
    ],
    queues: [{ name: 'q-old' }, { name: 'q-new' }],
    bindings: [
      {
        id: 'r1',
        source: 'src',
        destination: 'dst',
        destinationKind: 'exchange',
        destinationRoutingKey: 'orders.created',
      },
      { id: 'q-old', source: 'dst', destination: 'q-old', destinationKind: 'queue', routingKey: '#' },
      { id: 'q-new', source: 'dst', destination: 'q-new', destinationKind: 'queue', routingKey: 'orders.*' },
    ],
  });
  // `src` is fanout, so the rewrite happens regardless of the publish key; the
  // topic patterns on `dst` are evaluated against `orders.created`.
  const result = routeOnTopology(topology, { exchange: 'src', routingKey: 'anything' });
  assert.deepEqual(targets(result), [
    { queue: 'q-new', bindingPath: ['r1', 'q-new'] },
    { queue: 'q-old', bindingPath: ['r1', 'q-old'] },
  ]);
});

test('rewrites on branches that merge at one queue deliver exactly once with the stable shortest path', () => {
  const topology = compileTopology({
    exchanges: [
      { name: 'source', kind: 'fanout' },
      { name: 'mid', kind: 'direct' },
      { name: 'target', kind: 'topic' },
    ],
    queues: [{ name: 'q-shared' }],
    bindings: [
      // Branch A rewrites raw -> ready; branch B keeps raw.
      {
        id: 'm1',
        source: 'source',
        destination: 'mid',
        destinationKind: 'exchange',
        destinationRoutingKey: 'ready',
      },
      { id: 'm2', source: 'source', destination: 'target', destinationKind: 'exchange' },
      { id: 'm3', source: 'mid', destination: 'q-shared', destinationKind: 'queue', routingKey: 'ready' },
      { id: 'm4', source: 'target', destination: 'q-shared', destinationKind: 'queue', routingKey: 'raw' },
    ],
  });

  const result = routeOnTopology(topology, { exchange: 'source', routingKey: 'raw' });
  assert.deepEqual(targets(result), [{ queue: 'q-shared', bindingPath: ['m1', 'm3'] }]);

  // Reversed declaration order must not change the stable path.
  const reversed = compileTopology({
    ...{
      exchanges: [
        { name: 'source', kind: 'fanout' as const },
        { name: 'mid', kind: 'direct' as const },
        { name: 'target', kind: 'topic' as const },
      ],
      queues: [{ name: 'q-shared' }],
    },
    bindings: [
      { id: 'm4', source: 'target', destination: 'q-shared', destinationKind: 'queue', routingKey: 'raw' },
      { id: 'm3', source: 'mid', destination: 'q-shared', destinationKind: 'queue', routingKey: 'ready' },
      { id: 'm2', source: 'source', destination: 'target', destinationKind: 'exchange' },
      {
        id: 'm1',
        source: 'source',
        destination: 'mid',
        destinationKind: 'exchange',
        destinationRoutingKey: 'ready',
      },
    ],
  });
  assert.deepEqual(targets(routeOnTopology(reversed, { exchange: 'source', routingKey: 'raw' })), [
    { queue: 'q-shared', bindingPath: ['m1', 'm3'] },
  ]);
});

test('a rewrite can lengthen a path, so a shorter non-rewritten path still wins', () => {
  const topology = compileTopology({
    exchanges: [
      { name: 'entry', kind: 'fanout' },
      { name: 'long1', kind: 'fanout' },
      { name: 'long2', kind: 'fanout' },
    ],
    queues: [{ name: 'q' }],
    bindings: [
      // Direct 2-hop route.
      { id: 'z-direct', source: 'entry', destination: 'q', destinationKind: 'queue' },
      // Longer route whose edge rewrites, ending at the same queue.
      {
        id: 'a-first',
        source: 'entry',
        destination: 'long1',
        destinationKind: 'exchange',
        destinationRoutingKey: 'rewritten',
      },
      { id: 'b-second', source: 'long1', destination: 'long2', destinationKind: 'exchange' },
      { id: 'c-queue', source: 'long2', destination: 'q', destinationKind: 'queue' },
    ],
  });
  const result = routeOnTopology(topology, { exchange: 'entry', routingKey: 'k' });
  assert.deepEqual(targets(result), [{ queue: 'q', bindingPath: ['z-direct'] }]);
});

test('a key rewrite does not let a downstream alternate fire', () => {
  const topology = compileTopology({
    exchanges: [
      { name: 'entry', kind: 'fanout', alternateExchange: 'entry-dlx' },
      { name: 'down', kind: 'fanout', alternateExchange: 'down-dlx' },
      { name: 'entry-dlx', kind: 'fanout' },
      { name: 'down-dlx', kind: 'fanout' },
    ],
    queues: [{ name: 'q-live' }, { name: 'q-entry-dlx' }, { name: 'q-down-dlx' }],
    bindings: [
      {
        id: 'r1',
        source: 'entry',
        destination: 'down',
        destinationKind: 'exchange',
        destinationRoutingKey: 'ready',
      },
      { id: 'd1', source: 'down', destination: 'q-live', destinationKind: 'queue' },
      { id: 'x1', source: 'entry-dlx', destination: 'q-entry-dlx', destinationKind: 'queue' },
      { id: 'x2', source: 'down-dlx', destination: 'q-down-dlx', destinationKind: 'queue' },
    ],
  });
  const result = routeOnTopology(topology, { exchange: 'entry', routingKey: 'raw' });
  assert.equal(result.routable, true);
  assert.deepEqual(result.alternates, []);
  assert.deepEqual(targets(result), [{ queue: 'q-live', bindingPath: ['r1', 'd1'] }]);
});

test('the alternate is tried with the fallback root key only after the whole normal walk is empty', () => {
  // entry -> hop rewrites to `ready`, but hop has no queue for any key. The
  // alternate must be consulted only after that full, rewrite-aware walk found
  // nothing, and it starts from entry with the publish key `raw`.
  const topology = compileTopology({
    exchanges: [
      { name: 'entry', kind: 'fanout', alternateExchange: 'dlx' },
      { name: 'hop', kind: 'direct' },
      { name: 'dlx', kind: 'direct' },
    ],
    queues: [{ name: 'q-dead' }],
    bindings: [
      {
        id: 'h1',
        source: 'entry',
        destination: 'hop',
        destinationKind: 'exchange',
        destinationRoutingKey: 'ready',
      },
      { id: 'd1', source: 'dlx', destination: 'q-dead', destinationKind: 'queue', routingKey: 'raw' },
    ],
  });
  const result = routeOnTopology(topology, { exchange: 'entry', routingKey: 'raw' });
  assert.equal(result.routable, true);
  assert.deepEqual(result.alternates, [{ exchange: 'entry', alternateExchange: 'dlx' }]);
  assert.equal(result.resolvedFrom, 'dlx');
  assert.deepEqual(targets(result), [{ queue: 'q-dead', bindingPath: ['d1'] }]);
});

test('a rewrite that makes a normal path deliverable stops the alternate chain', () => {
  const topology = compileTopology({
    exchanges: [
      { name: 'entry', kind: 'fanout', alternateExchange: 'dlx' },
      { name: 'hop', kind: 'fanout' },
      { name: 'dlx', kind: 'fanout' },
    ],
    queues: [{ name: 'q-live' }, { name: 'q-dead' }],
    bindings: [
      {
        id: 'h1',
        source: 'entry',
        destination: 'hop',
        destinationKind: 'exchange',
        destinationRoutingKey: 'ready',
      },
      { id: 'h2', source: 'hop', destination: 'q-live', destinationKind: 'queue' },
      { id: 'd1', source: 'dlx', destination: 'q-dead', destinationKind: 'queue' },
    ],
  });
  const result = routeOnTopology(topology, { exchange: 'entry', routingKey: 'raw' });
  assert.deepEqual(result.alternates, []);
  assert.deepEqual(targets(result), [{ queue: 'q-live', bindingPath: ['h1', 'h2'] }]);
});

test('rewrite keys are literal: wildcard characters are not interpreted', () => {
  const topology = compileTopology({
    exchanges: [
      { name: 'src', kind: 'fanout' },
      { name: 'dst', kind: 'direct' },
      { name: 'topic-dst', kind: 'topic' },
    ],
    queues: [{ name: 'q-literal' }, { name: 'q-star' }],
    bindings: [
      {
        id: 'r1',
        source: 'src',
        destination: 'dst',
        destinationKind: 'exchange',
        destinationRoutingKey: 'a.*',
      },
      { id: 'd1', source: 'dst', destination: 'q-literal', destinationKind: 'queue', routingKey: 'a.*' },
      {
        id: 'r2',
        source: 'src',
        destination: 'topic-dst',
        destinationKind: 'exchange',
        destinationRoutingKey: 'a.*',
      },
      { id: 'd2', source: 'topic-dst', destination: 'q-star', destinationKind: 'queue', routingKey: 'a.#' },
    ],
  });
  const result = routeOnTopology(topology, { exchange: 'src', routingKey: 'x' });
  // The direct edge compares `a.*` literally; the topic edge treats it as a
  // pattern with one wildcard segment.
  assert.deepEqual(targets(result), [
    { queue: 'q-literal', bindingPath: ['r1', 'd1'] },
    { queue: 'q-star', bindingPath: ['r2', 'd2'] },
  ]);
});

test('an empty rewrite key is the zero-segment key', () => {
  const topology = compileTopology({
    exchanges: [{ name: 'src', kind: 'fanout' }, { name: 'dst', kind: 'direct' }],
    queues: [{ name: 'q-zero' }],
    bindings: [
      {
        id: 'r1',
        source: 'src',
        destination: 'dst',
        destinationKind: 'exchange',
        destinationRoutingKey: '',
      },
      { id: 'd1', source: 'dst', destination: 'q-zero', destinationKind: 'queue', routingKey: '' },
    ],
  });
  const result = routeOnTopology(topology, { exchange: 'src', routingKey: 'raw' });
  assert.deepEqual(targets(result), [{ queue: 'q-zero', bindingPath: ['r1', 'd1'] }]);
});

test('compatibility aliases are accepted and must agree', () => {
  const base = {
    exchanges: [{ name: 'src', kind: 'fanout' as const }, { name: 'dst', kind: 'direct' as const }],
    queues: [{ name: 'q' }],
  };
  for (const field of ['rewriteRoutingKey', 'newRoutingKey', 'nextRoutingKey'] as const) {
    const topology = compileTopology({
      ...base,
      bindings: [
        {
          id: 'r1',
          source: 'src',
          destination: 'dst',
          destinationKind: 'exchange',
          [field]: 'ready',
        },
        { id: 'd1', source: 'dst', destination: 'q', destinationKind: 'queue', routingKey: 'ready' },
      ],
    });
    assert.deepEqual(targets(routeOnTopology(topology, { exchange: 'src' })), [
      { queue: 'q', bindingPath: ['r1', 'd1'] },
    ]);
  }

  assert.throws(
    () =>
      compileTopology({
        ...base,
        bindings: [
          {
            id: 'bad',
            source: 'src',
            destination: 'dst',
            destinationKind: 'exchange',
            destinationRoutingKey: 'ready',
            newRoutingKey: 'other',
          },
        ],
      }),
    (error: unknown) =>
      error instanceof RouterError &&
      error.code === 'INVALID_TOPOLOGY' &&
      /conflicting key rewrites/.test(error.message),
  );
});

test('rewrite validation rejects queue destinations, non-strings and malformed keys', () => {
  const cases: Array<{ name: string; binding: Record<string, unknown>; match: RegExp }> = [
    {
      name: 'queue destination',
      binding: { id: 'b', source: 'e', destination: 'q', destinationKind: 'queue', destinationRoutingKey: 'ready' },
      match: /only exchange destinations have a next hop/,
    },
    {
      name: 'non-string rewrite',
      binding: {
        id: 'b',
        source: 'e',
        destination: 'x',
        destinationKind: 'exchange',
        destinationRoutingKey: 7,
      },
      match: /must be a string/,
    },
    {
      name: 'empty segment',
      binding: {
        id: 'b',
        source: 'e',
        destination: 'x',
        destinationKind: 'exchange',
        destinationRoutingKey: 'a..b',
      },
      match: /empty segment/,
    },
  ];
  for (const testCase of cases) {
    assert.throws(
      () =>
        compileTopology({
          exchanges: [
            { name: 'e', kind: 'fanout' },
            { name: 'x', kind: 'direct' },
          ],
          queues: [{ name: 'q' }],
          bindings: [testCase.binding as never],
        }),
      (error: unknown) =>
        error instanceof RouterError &&
        error.code === 'INVALID_TOPOLOGY' &&
        testCase.match.test(error.message),
      testCase.name,
    );
  }
});

test('rewrite cycles stay linear rather than growing paths', () => {
  // A ring where each edge alternates the key between `raw` and `ready`, plus
  // a second ring edge so two keys are in play. Every (exchange, key) state is
  // expanded once, so the walk terminates even though the ring is closed.
  const size = 30;
  const exchanges = [];
  const bindings = [];
  for (let i = 0; i < size; i++) {
    exchanges.push({ name: `e${i}`, kind: 'fanout' as const });
  }
  for (let i = 0; i < size; i++) {
    const next = (i + 1) % size;
    bindings.push({
      id: `f${String(i).padStart(3, '0')}`,
      source: `e${i}`,
      destination: `e${next}`,
      destinationKind: 'exchange' as const,
      destinationRoutingKey: i % 2 === 0 ? 'ready' : 'raw',
    });
  }
  const topology = compileTopology({ exchanges, queues: [{ name: 'unused' }], bindings });
  const started = performance.now();
  const traversal = traverseNormal(topology, 'e0', parseRoutingKey('raw'));
  const elapsed = performance.now() - started;

  assert.equal(traversal.queues.size, 0);
  assert.ok(
    traversal.stats.exchangesExpanded <= size * 2,
    `expanded ${traversal.stats.exchangesExpanded} states for ${size} exchanges`,
  );
  assert.ok(elapsed < 250, `rewrite ring took ${elapsed.toFixed(1)}ms`);
});

test('routes with rewrites are deterministic and frozen', () => {
  const router = new Router(acceptanceTopology());
  const first = router.route({ exchange: 'inlet', routingKey: 'raw' });
  for (let i = 0; i < 25; i++) {
    assert.deepEqual(router.route({ exchange: 'inlet', routingKey: 'raw' }), first);
  }
  assert.ok(Object.isFrozen(first.targets[0].bindingPath));
});

test('rewrite keys survive canonicalisation and snapshot round-trips', async () => {
  const { canonicalTopology, loadSnapshot, saveSnapshot } = await import('../src/index.ts');

  // Canonical form keeps the rewrite, and normalises an alias to the canonical
  // field name so equal topologies hash equally.
  const aliased: TopologyInput = {
    exchanges: [{ name: 'src', kind: 'fanout' }, { name: 'dst', kind: 'direct' }],
    queues: [{ name: 'q' }],
    bindings: [
      {
        id: 'r1',
        source: 'src',
        destination: 'dst',
        destinationKind: 'exchange',
        newRoutingKey: 'ready',
      },
      { id: 'd1', source: 'dst', destination: 'q', destinationKind: 'queue', routingKey: 'ready' },
    ],
  };
  const canonical: TopologyInput = {
    ...aliased,
    bindings: [
      {
        id: 'r1',
        source: 'src',
        destination: 'dst',
        destinationKind: 'exchange',
        destinationRoutingKey: 'ready',
      },
      { id: 'd1', source: 'dst', destination: 'q', destinationKind: 'queue', routingKey: 'ready' },
    ],
  };
  assert.equal(canonicalTopology(aliased), canonicalTopology(canonical));

  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const root = join(process.cwd(), '.scratch');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'rewrite-'));
  try {
    const path = join(dir, 'topology.json');
    await saveSnapshot({ path }, canonical, 1);
    const loaded = await loadSnapshot({ path });
    assert.ok(loaded);
    // The rewrite survives the round-trip and still routes.
    const router = Router.fromSnapshot(loaded);
    const result = router.route({ exchange: 'src', routingKey: 'raw' });
    assert.equal(result.resolvedFrom, 'src');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
