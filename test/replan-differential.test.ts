/**
 * Differential tests for the recomputation planner.
 *
 * Random tiny instances, each with a random previous-round allocation, are
 * solved both by `replan` and by an exhaustive reference that applies the full
 * four-level objective (served, then retained, then cost, then lexicographic
 * share vector). Every divergence points at a real solver bug rather than a
 * shared assumption.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { replan } from '../src/planner.ts';
import { verifyPlan, shareVector } from '../src/verify.ts';
import { bruteForceReplan } from './replan-bruteforce.ts';
import type { RefReplanInput, PreviousRef } from './replan-bruteforce.ts';

/** Deterministic xorshift32 so failures are reproducible. */
function makeRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x100000000;
  };
}

function randomInt(random: () => number, min: number, max: number): number {
  return min + Math.floor(random() * (max - min + 1));
}

/**
 * Builds a random current mesh and a random previous allocation. The previous
 * allocation is drawn independently of the current edge set, so some previous
 * routes are withdrawn (endpoint removed, or the edge no longer allowed), which
 * exercises the full-loss branch.
 */
function randomInstance(random: () => number): RefReplanInput {
  const sourceCount = randomInt(random, 1, 3);
  const clusterCount = randomInt(random, 1, 3);
  const sources = Array.from({ length: sourceCount }, (_, i) => ({
    id: `s${i}`,
    demand: BigInt(randomInt(random, 0, 4)),
  }));
  const clusters = Array.from({ length: clusterCount }, (_, j) => ({
    id: `c${j}`,
    capacity: BigInt(randomInt(random, 0, 4)),
  }));

  const edges: RefReplanInput['edges'] = [];
  for (const source of sources) {
    for (const cluster of clusters) {
      if (random() < 0.55) {
        edges.push({
          source: source.id,
          cluster: cluster.id,
          cost: BigInt(randomInt(random, 0, 3)),
        });
      }
    }
  }

  const previousShares: PreviousRef[] = [];
  // Shares on current routes (some routes get none, mimicking an old plan).
  for (const edge of edges) {
    if (random() < 0.7) {
      previousShares.push({
        source: edge.source,
        cluster: edge.cluster,
        requests: BigInt(randomInt(random, 0, 4)),
      });
    }
  }
  // Withdrawn routes: edges that are no longer allowed.
  for (const source of sources) {
    for (const cluster of clusters) {
      const exists = edges.some(
        (edge) => edge.source === source.id && edge.cluster === cluster.id,
      );
      if (!exists && random() < 0.4) {
        previousShares.push({
          source: source.id,
          cluster: cluster.id,
          requests: BigInt(randomInt(random, 0, 4)),
        });
      }
    }
  }
  // A route whose cluster was removed outright.
  if (random() < 0.3) {
    previousShares.push({
      source: sources[randomInt(random, 0, sourceCount - 1)]!.id,
      cluster: 'retired-cluster',
      requests: BigInt(randomInt(random, 0, 3)),
    });
  }

  return { sources, clusters, edges, previousShares };
}

function serialize(instance: RefReplanInput): unknown {
  return {
    sources: instance.sources.map((s) => [s.id, s.demand.toString()]),
    clusters: instance.clusters.map((c) => [c.id, c.capacity.toString()]),
    edges: instance.edges.map((e) => [e.source, e.cluster, e.cost.toString()]),
    previousShares: instance.previousShares.map((p) => [
      p.source,
      p.cluster,
      p.requests.toString(),
    ]),
  };
}

test('replan matches the exhaustive reference on random instances', () => {
  const random = makeRandom(0x9e3779b9);
  const rounds = 500;

  for (let round = 0; round < rounds; round++) {
    const instance = randomInstance(random);
    const expected = bruteForceReplan(instance);
    const result = replan(instance);

    assert.equal(
      result.summary.served,
      expected.served,
      `served mismatch at round ${round}: ${JSON.stringify(serialize(instance))}`,
    );
    assert.equal(
      result.summary.retainedTotal,
      expected.retained,
      `retained mismatch at round ${round}: ${JSON.stringify(serialize(instance))}`,
    );
    assert.equal(
      result.summary.totalCost,
      expected.cost,
      `cost mismatch at round ${round}: ${JSON.stringify(serialize(instance))}`,
    );
    assert.deepEqual(
      shareVector(instance, result),
      expected.shareVector,
      `share vector mismatch at round ${round}: ${JSON.stringify(serialize(instance))}`,
    );
    assert.deepEqual(verifyPlan(instance, result), { ok: true, errors: [] });
  }
});

test('replan stays exact with only zero-cost edges and heavy retention ties', () => {
  const random = makeRandom(0x1234567);
  for (let round = 0; round < 300; round++) {
    const sourceCount = randomInt(random, 1, 3);
    const clusterCount = randomInt(random, 1, 3);
    const sources = Array.from({ length: sourceCount }, (_, i) => ({
      id: `s${i}`,
      demand: BigInt(randomInt(random, 0, 5)),
    }));
    const clusters = Array.from({ length: clusterCount }, (_, j) => ({
      id: `c${j}`,
      capacity: BigInt(randomInt(random, 0, 5)),
    }));
    const edges: RefReplanInput['edges'] = [];
    for (const source of sources) {
      for (const cluster of clusters) {
        if (random() < 0.7) {
          edges.push({ source: source.id, cluster: cluster.id, cost: 0n });
        }
      }
    }
    const previousShares: PreviousRef[] = edges.map((edge) => ({
      source: edge.source,
      cluster: edge.cluster,
      requests: BigInt(randomInt(random, 0, 4)),
    }));
    const instance: RefReplanInput = { sources, clusters, edges, previousShares };

    const expected = bruteForceReplan(instance);
    const result = replan(instance);
    assert.equal(result.summary.served, expected.served);
    assert.equal(result.summary.retainedTotal, expected.retained);
    assert.equal(result.summary.totalCost, expected.cost);
    assert.deepEqual(shareVector(instance, result), expected.shareVector);
    assert.deepEqual(verifyPlan(instance, result), { ok: true, errors: [] });
  }
});

test('dense 3x3 replanning grids match the reference exactly', () => {
  const random = makeRandom(0x51ed270b);
  for (let round = 0; round < 300; round++) {
    const sources = Array.from({ length: 3 }, (_, i) => ({
      id: `s${i}`,
      demand: BigInt(randomInt(random, 0, 3)),
    }));
    const clusters = Array.from({ length: 3 }, (_, j) => ({
      id: `c${j}`,
      capacity: BigInt(randomInt(random, 0, 3)),
    }));
    const edges: RefReplanInput['edges'] = [];
    for (const source of sources) {
      for (const cluster of clusters) {
        if (random() < 0.85) {
          edges.push({
            source: source.id,
            cluster: cluster.id,
            cost: BigInt(randomInt(random, 0, 2)),
          });
        }
      }
    }
    const previousShares: PreviousRef[] = [];
    for (const edge of edges) {
      if (random() < 0.8) {
        previousShares.push({
          source: edge.source,
          cluster: edge.cluster,
          requests: BigInt(randomInt(random, 0, 3)),
        });
      }
    }
    const instance: RefReplanInput = { sources, clusters, edges, previousShares };
    const expected = bruteForceReplan(instance);
    const result = replan(instance);
    assert.equal(result.summary.served, expected.served, `round ${round}`);
    assert.equal(result.summary.retainedTotal, expected.retained, `round ${round}`);
    assert.equal(result.summary.totalCost, expected.cost, `round ${round}`);
    assert.deepEqual(
      shareVector(instance, result),
      expected.shareVector,
      `round ${round}: ${JSON.stringify(serialize(instance))}`,
    );
  }
});

test('the full previous-share reconciliation is internally consistent', () => {
  const random = makeRandom(0xc0ffee);
  for (let round = 0; round < 200; round++) {
    const instance = randomInstance(random);
    const result = replan(instance);

    let retained = 0n;
    let previous = 0n;
    let lost = 0n;
    for (const share of result.routeShares) {
      // Every retained unit is the smaller of the new and old share.
      assert.equal(
        share.retained,
        share.requests < share.previousRequests
          ? share.requests
          : share.previousRequests,
      );
      assert.equal(share.lost, share.previousRequests - share.retained);
      retained += share.retained;
      previous += share.previousRequests;
      lost += share.lost;
    }
    assert.equal(result.summary.retainedTotal, retained);
    assert.equal(result.summary.previousTotal, previous);
    assert.equal(result.summary.lostTotal, lost);
    assert.equal(previous, retained + lost);

    // Withdrawn routes carry zero new share and lose everything.
    for (const share of result.routeShares) {
      if (share.withdrawn) {
        assert.equal(share.requests, 0n);
        assert.equal(share.retained, 0n);
        assert.equal(share.lost, share.previousRequests);
      }
    }

    // Every current route appears exactly once and the order is canonical.
    const liveShares = result.routeShares.filter((share) => !share.withdrawn);
    assert.equal(liveShares.length, instance.edges.length);
    const keys = liveShares.map((share) => `${share.source}->${share.cluster}`);
    assert.deepEqual(keys, [...keys].sort());
  }
});
