/**
 * End-to-end behavioural tests for the recomputation planner (`replan`).
 *
 * These pin the four-level objective order — served, then retained previous
 * share, then cost, then the lexicographic share vector — the per-route
 * retained/lost reconciliation (including withdrawn routes), exactness beyond
 * the safe-integer range, and validation of the previous-share input.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { plan, replan } from '../src/planner.ts';
import { verifyPlan, shareVector } from '../src/verify.ts';
import { REPLAN_TIE_BREAK } from '../src/types.ts';
import type { ReplanInput } from '../src/types.ts';

/** Looks up a route's reconciliation entry by its endpoints. */
function shareOf(
  result: ReturnType<typeof replan>,
  source: string,
  cluster: string,
) {
  const entry = result.routeShares.find(
    (share) => share.source === source && share.cluster === cluster,
  );
  assert.ok(entry !== undefined, `missing route share ${source} -> ${cluster}`);
  return entry!;
}

test('capacity tightening moves the flexible source off the only path of the constrained one', () => {
  // Round zero both sources send into "shared". The cluster then drops from
  // 200 to 100. "stuck" has no other outlet, so "flexible" must vacate the
  // shared cluster even though its own share there is the one sacrificed.
  const input: ReplanInput = {
    sources: [
      { id: 'flexible', demand: 100n },
      { id: 'stuck', demand: 100n },
    ],
    clusters: [
      { id: 'shared', capacity: 100n },
      { id: 'flex-home', capacity: 100n },
    ],
    edges: [
      { source: 'flexible', cluster: 'shared', cost: 7n },
      { source: 'flexible', cluster: 'flex-home', cost: 1n },
      { source: 'stuck', cluster: 'shared', cost: 0n },
    ],
    previousShares: [
      { source: 'flexible', cluster: 'shared', requests: 100n },
      { source: 'stuck', cluster: 'shared', requests: 100n },
    ],
  };
  const result = replan(input);

  // Objective 1: accept the feasible maximum.
  assert.equal(result.summary.served, 200n);
  assert.equal(result.summary.unserved, 0n);
  // Objective 2: keep the maximum possible old share — exactly stuck's 100.
  assert.equal(result.summary.retainedTotal, 100n);
  assert.equal(result.summary.lostTotal, 100n);
  assert.equal(result.summary.previousTotal, 200n);
  assert.deepEqual(verifyPlan(input, result), { ok: true, errors: [] });

  // The constrained source keeps its single route; the flexible one relocates.
  assert.equal(shareOf(result, 'stuck', 'shared').requests, 100n);
  assert.equal(shareOf(result, 'stuck', 'shared').retained, 100n);
  assert.equal(shareOf(result, 'flexible', 'shared').requests, 0n);
  assert.equal(shareOf(result, 'flexible', 'shared').retained, 0n);
  assert.equal(shareOf(result, 'flexible', 'shared').lost, 100n);
  assert.equal(shareOf(result, 'flexible', 'flex-home').requests, 100n);
  assert.equal(shareOf(result, 'flexible', 'flex-home').retained, 0n);

  // Every retained amount equals the smaller of the new and old share.
  for (const share of result.routeShares) {
    assert.equal(
      share.retained,
      share.requests < share.previousRequests
        ? share.requests
        : share.previousRequests,
    );
  }
});

test('two plans with equal served differ in sacrificed old share versus added cost', () => {
  // Every permutation serves all 20 units. Keeping the old (crossed) share
  // costs 200; the cheap crossed-out plan costs 0 but retains nothing. The
  // replan objective must buy back the old share and pay the extra cost.
  const input: ReplanInput = {
    sources: [
      { id: 'a', demand: 10n },
      { id: 'b', demand: 10n },
    ],
    clusters: [
      { id: 'x', capacity: 10n },
      { id: 'y', capacity: 10n },
    ],
    edges: [
      { source: 'a', cluster: 'x', cost: 0n },
      { source: 'a', cluster: 'y', cost: 10n },
      { source: 'b', cluster: 'x', cost: 10n },
      { source: 'b', cluster: 'y', cost: 0n },
    ],
    previousShares: [
      { source: 'a', cluster: 'y', requests: 10n },
      { source: 'b', cluster: 'x', requests: 10n },
    ],
  };

  const cheap = plan(input);
  assert.equal(cheap.summary.served, 20n);
  assert.equal(cheap.summary.totalCost, 0n);

  const kept = replan(input);
  assert.equal(kept.summary.served, 20n);
  // Same acceptance, opposite retention/cost trade-off.
  assert.equal(kept.summary.retainedTotal, 20n);
  assert.equal(kept.summary.lostTotal, 0n);
  assert.equal(kept.summary.totalCost, 200n);
  assert.equal(shareOf(kept, 'a', 'y').retained, 10n);
  assert.equal(shareOf(kept, 'b', 'x').retained, 10n);
  assert.deepEqual(verifyPlan(input, kept), { ok: true, errors: [] });
});

test('retained is the smaller of the new and old share when a route shrinks', () => {
  const input: ReplanInput = {
    sources: [{ id: 's', demand: 40n }],
    clusters: [
      { id: 'c1', capacity: 15n },
      { id: 'c2', capacity: 25n },
    ],
    edges: [
      { source: 's', cluster: 'c1', cost: 0n },
      { source: 's', cluster: 'c2', cost: 1n },
    ],
    previousShares: [
      { source: 's', cluster: 'c1', requests: 30n },
      { source: 's', cluster: 'c2', requests: 10n },
    ],
  };
  const result = replan(input);
  assert.equal(result.summary.served, 40n);
  // c1 keeps 15 of its old 30 (capacity bound); c2 grows to 25 but keeps only
  // its old 10, the extra 15 being newly placed.
  const c1 = shareOf(result, 's', 'c1');
  const c2 = shareOf(result, 's', 'c2');
  assert.equal(c1.requests, 15n);
  assert.equal(c1.previousRequests, 30n);
  assert.equal(c1.retained, 15n);
  assert.equal(c1.lost, 15n);
  assert.equal(c2.requests, 25n);
  assert.equal(c2.previousRequests, 10n);
  assert.equal(c2.retained, 10n);
  assert.equal(c2.lost, 0n);
  assert.equal(result.summary.retainedTotal, 25n);
  assert.equal(result.summary.lostTotal, 15n);
});

test('withdrawn routes lose their entire previous share and stay at zero new share', () => {
  const input: ReplanInput = {
    sources: [
      { id: 'alpha', demand: 60n },
      { id: 'beta', demand: 40n },
    ],
    clusters: [
      { id: 'main', capacity: 70n },
      { id: 'side', capacity: 30n },
    ],
    edges: [
      { source: 'alpha', cluster: 'main', cost: 2n },
      { source: 'beta', cluster: 'main', cost: 2n },
      { source: 'beta', cluster: 'side', cost: 0n },
    ],
    previousShares: [
      { source: 'alpha', cluster: 'main', requests: 50n },
      // Edge withdrawn: the cluster no longer exists.
      { source: 'alpha', cluster: 'retired', requests: 20n },
      // Edge withdrawn: the source no longer exists.
      { source: 'gone', cluster: 'main', requests: 15n },
    ],
  };
  const result = replan(input);
  assert.equal(result.summary.served, 100n);
  assert.equal(result.summary.previousTotal, 85n);
  assert.equal(result.summary.retainedTotal, 50n);
  assert.equal(result.summary.lostTotal, 35n);

  const retired = shareOf(result, 'alpha', 'retired');
  assert.equal(retired.withdrawn, true);
  assert.equal(retired.requests, 0n);
  assert.equal(retired.retained, 0n);
  assert.equal(retired.lost, 20n);

  const gone = shareOf(result, 'gone', 'main');
  assert.equal(gone.withdrawn, true);
  assert.equal(gone.requests, 0n);
  assert.equal(gone.lost, 15n);

  // Live routes are never marked withdrawn.
  for (const share of result.routeShares) {
    if (!share.withdrawn) assert.equal(share.withdrawn, false);
  }
  assert.deepEqual(verifyPlan(input, result), { ok: true, errors: [] });
});

test('the reconciliation covers every current route even with no previous share', () => {
  const input: ReplanInput = {
    sources: [{ id: 's', demand: 5n }],
    clusters: [
      { id: 'c1', capacity: 2n },
      { id: 'c2', capacity: 3n },
    ],
    edges: [
      { source: 's', cluster: 'c1', cost: 0n },
      { source: 's', cluster: 'c2', cost: 0n },
    ],
    previousShares: [],
  };
  const result = replan(input);
  assert.equal(result.routeShares.length, 2);
  for (const share of result.routeShares) {
    assert.equal(share.previousRequests, 0n);
    assert.equal(share.retained, 0n);
    assert.equal(share.lost, 0n);
    assert.equal(share.withdrawn, false);
  }
  assert.equal(result.summary.previousTotal, 0n);
  assert.equal(result.summary.retainedTotal, 0n);
});

test('retained retention tie falls through to the stable lexicographic rule', () => {
  // s0 can be served by either cluster; keeping its 3 old units on c0 versus
  // moving them to c1 both retain the same amount and cost the same. The
  // canonical rule puts (s0, c0) first, so that coordinate is minimised.
  const input: ReplanInput = {
    sources: [
      { id: 's0', demand: 3n },
      { id: 's2', demand: 3n },
    ],
    clusters: [
      { id: 'c0', capacity: 1n },
      { id: 'c1', capacity: 2n },
    ],
    edges: [
      { source: 's0', cluster: 'c0', cost: 1n },
      { source: 's0', cluster: 'c1', cost: 0n },
      { source: 's2', cluster: 'c0', cost: 1n },
    ],
    previousShares: [
      { source: 's0', cluster: 'c0', requests: 3n },
      { source: 's2', cluster: 'c0', requests: 3n },
    ],
  };
  const result = replan(input);
  assert.equal(result.summary.served, 3n);
  assert.equal(result.summary.retainedTotal, 1n);
  assert.deepEqual(shareVector(input, result), [
    { source: 's0', cluster: 'c0', requests: 0n },
    { source: 's0', cluster: 'c1', requests: 2n },
    { source: 's2', cluster: 'c0', requests: 1n },
  ]);
  assert.deepEqual(verifyPlan(input, result), { ok: true, errors: [] });
});

test('replan stays exact when every quantity exceeds Number.MAX_SAFE_INTEGER', () => {
  const huge = 10n ** 40n;
  const input: ReplanInput = {
    sources: [
      { id: 'a', demand: huge },
      { id: 'b', demand: huge },
    ],
    clusters: [
      { id: 'x', capacity: huge },
      { id: 'y', capacity: huge - 1000n },
    ],
    edges: [
      { source: 'a', cluster: 'x', cost: 0n },
      { source: 'a', cluster: 'y', cost: 5n },
      { source: 'b', cluster: 'x', cost: 7n },
      { source: 'b', cluster: 'y', cost: 0n },
    ],
    // Both old routes point at x, whose capacity can no longer hold both.
    previousShares: [
      { source: 'a', cluster: 'x', requests: huge },
      { source: 'b', cluster: 'x', requests: huge },
    ],
  };
  const result = replan(input);
  assert.ok(huge > BigInt(Number.MAX_SAFE_INTEGER));
  assert.equal(result.summary.served, huge + huge - 1000n);
  assert.equal(result.summary.unserved, 1000n);
  assert.equal(result.summary.previousTotal, huge * 2n);
  // Retention is a bigint total, exact past the safe-integer boundary.
  assert.equal(result.summary.retainedTotal, huge);
  assert.equal(result.summary.lostTotal, huge);
  for (const share of result.routeShares) {
    assert.equal(
      share.retained,
      share.requests < share.previousRequests
        ? share.requests
        : share.previousRequests,
    );
  }
  assert.deepEqual(verifyPlan(input, result), { ok: true, errors: [] });
});

test('a route can never retain more than its new share or its old share', () => {
  const input: ReplanInput = {
    sources: [
      { id: 'p', demand: 12n },
      { id: 'q', demand: 8n },
    ],
    clusters: [
      { id: 'c1', capacity: 10n },
      { id: 'c2', capacity: 10n },
    ],
    edges: [
      { source: 'p', cluster: 'c1', cost: 0n },
      { source: 'p', cluster: 'c2', cost: 3n },
      { source: 'q', cluster: 'c1', cost: 2n },
      { source: 'q', cluster: 'c2', cost: 0n },
    ],
    previousShares: [
      { source: 'p', cluster: 'c1', requests: 9n },
      { source: 'q', cluster: 'c2', requests: 11n },
    ],
  };
  const result = replan(input);
  for (const share of result.routeShares) {
    assert.ok(share.retained <= share.requests);
    assert.ok(share.retained <= share.previousRequests);
    assert.ok(share.lost >= 0n);
    assert.equal(share.previousRequests, share.retained + share.lost);
  }
  assert.deepEqual(verifyPlan(input, result), { ok: true, errors: [] });
});

test('replan exposes the declared deterministic tie-break chain', () => {
  assert.equal(REPLAN_TIE_BREAK.primary, 'maximise total served');
  assert.match(REPLAN_TIE_BREAK.secondary, /retained previous share/);
  assert.match(REPLAN_TIE_BREAK.tertiary, /minimise total cost/);
  assert.match(REPLAN_TIE_BREAK.quaternary, /lexicographically smallest share vector/);
});

test('replan rejects duplicate previous shares for the same route', () => {
  const input: ReplanInput = {
    sources: [{ id: 's', demand: 1n }],
    clusters: [{ id: 'c', capacity: 1n }],
    edges: [{ source: 's', cluster: 'c', cost: 0n }],
    previousShares: [
      { source: 's', cluster: 'c', requests: 1n },
      { source: 's', cluster: 'c', requests: 1n },
    ],
  };
  assert.throws(() => replan(input), /duplicate previous share/);
});

test('replan rejects a missing or non-array previousShares', () => {
  assert.throws(
    () =>
      replan({
        sources: [{ id: 's', demand: 1n }],
        clusters: [{ id: 'c', capacity: 1n }],
        edges: [{ source: 's', cluster: 'c', cost: 0n }],
      } as unknown as ReplanInput),
    /previousShares array/,
  );
});

test('replan rejects a negative previous share', () => {
  const input: ReplanInput = {
    sources: [{ id: 's', demand: 1n }],
    clusters: [{ id: 'c', capacity: 1n }],
    edges: [{ source: 's', cluster: 'c', cost: 0n }],
    previousShares: [{ source: 's', cluster: 'c', requests: -2n }],
  };
  assert.throws(() => replan(input), /non-negative/);
});

test('replan rejects a previous share with non-string endpoints', () => {
  const input = {
    sources: [{ id: 's', demand: 1n }],
    clusters: [{ id: 'c', capacity: 1n }],
    edges: [{ source: 's', cluster: 'c', cost: 0n }],
    previousShares: [{ source: 4, cluster: 'c', requests: 1n }],
  } as unknown as ReplanInput;
  assert.throws(() => replan(input), /string source and cluster/);
});

test('replan does not mutate the caller input', () => {
  const input: ReplanInput = {
    sources: [{ id: 's', demand: 5n }],
    clusters: [{ id: 'c', capacity: 3n }],
    edges: [{ source: 's', cluster: 'c', cost: 0n }],
    previousShares: [{ source: 's', cluster: 'c', requests: 4n }],
  };
  const snapshot = JSON.stringify(input, (_k, v) =>
    typeof v === 'bigint' ? v.toString() : v,
  );
  replan(input);
  assert.equal(
    JSON.stringify(input, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)),
    snapshot,
  );
});

test('repeated replan calls are bit-for-bit deterministic', () => {
  const input: ReplanInput = {
    sources: [
      { id: 'a', demand: 7n },
      { id: 'b', demand: 7n },
    ],
    clusters: [
      { id: 'x', capacity: 6n },
      { id: 'y', capacity: 6n },
    ],
    edges: [
      { source: 'a', cluster: 'x', cost: 0n },
      { source: 'a', cluster: 'y', cost: 1n },
      { source: 'b', cluster: 'x', cost: 1n },
      { source: 'b', cluster: 'y', cost: 0n },
    ],
    previousShares: [
      { source: 'a', cluster: 'x', requests: 5n },
      { source: 'b', cluster: 'y', requests: 5n },
    ],
  };
  const first = JSON.stringify(replan(input).routeShares, (_k, v) =>
    typeof v === 'bigint' ? v.toString() : v,
  );
  for (let i = 0; i < 25; i++) {
    assert.equal(
      JSON.stringify(replan(input).routeShares, (_k, v) =>
        typeof v === 'bigint' ? v.toString() : v,
      ),
      first,
    );
  }
});
