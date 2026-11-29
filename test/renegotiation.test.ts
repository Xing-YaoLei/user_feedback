import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  renegotiate,
  NegotiationSession,
  StaleProgressError,
  InvalidProgressError,
  NegotiationInputError,
  verifySuccessOutcome,
} from '../src/index.ts';
import type {
  Offer,
  RenegotiationInput,
  RenegotiationOutcome,
  RenegotiationSuccess,
  RenegotiationProgress,
  FeatureId,
} from '../src/index.ts';
import { compareIds } from '../src/normalize.ts';

/* -------------------------------------------------------------------------- */
/* Independent brute-force oracle for the renegotiation ordering              */
/* -------------------------------------------------------------------------- */

function evalRaw(expr: any, on: ReadonlySet<FeatureId>): boolean {
  switch (expr.op) {
    case 'feature':
      return on.has(expr.feature);
    case 'not':
      return !evalRaw(expr.arg, on);
    case 'and':
      return expr.args.every((a: any) => evalRaw(a, on));
    case 'or':
      return expr.args.some((a: any) => evalRaw(a, on));
    case 'atMost':
      return expr.features.filter((f: FeatureId) => on.has(f)).length <= expr.count;
    case 'atLeast':
      return expr.features.filter((f: FeatureId) => on.has(f)).length >= expr.count;
    case 'exactly':
      return expr.features.filter((f: FeatureId) => on.has(f)).length === expr.count;
    default:
      throw new Error(`unknown op ${expr.op}`);
  }
}

function oracleUniverse(offers: readonly Offer[], input?: RenegotiationInput): FeatureId[] {
  const set = new Set<FeatureId>();
  const visit = (expr: any): void => {
    switch (expr.op) {
      case 'feature':
        set.add(expr.feature);
        break;
      case 'not':
        visit(expr.arg);
        break;
      case 'and':
      case 'or':
        expr.args.forEach(visit);
        break;
      case 'atMost':
      case 'atLeast':
      case 'exactly':
        expr.features.forEach((f: FeatureId) => set.add(f));
        break;
    }
  };
  for (const offer of offers) {
    offer.supportedFeatures.forEach((f) => set.add(f));
    (offer.requiredFeatures ?? []).forEach((f) => set.add(f));
    (offer.constraints ?? []).forEach((c) => visit(c.expr));
  }
  // Mirror the engine: current/locked features are decision variables even if
  // no offer advertises them (support rules then veto them).
  if (input !== undefined) {
    for (const f of input.currentFeatures) set.add(f);
    for (const f of input.lockedFeatures ?? []) set.add(f);
  }
  return [...set].sort(compareIds);
}

interface OraclePlan {
  readonly features: readonly FeatureId[];
  readonly churn: number;
  readonly benefit: number;
  readonly protocolVersion: string;
}

/**
 * Enumerate every (protocol, feature subset) accepted by all parties and
 * select by the renegotiation priority: lock preservation (filtered first),
 * minimum churn, maximum benefit, lex-smallest feature list, smallest protocol.
 */
function referenceRenegotiate(
  offers: readonly Offer[],
  benefits: Record<FeatureId, number>,
  input: RenegotiationInput,
): { satisfiable: boolean; plan: OraclePlan | null } {
  const universe = oracleUniverse(offers, input);
  const current = new Set(input.currentFeatures);
  const locked = new Set(input.lockedFeatures ?? []);
  const protocols = [...new Set(offers.flatMap((o) => o.protocolVersions))].sort(compareIds);

  const churnOf = (selected: Set<FeatureId>): number => {
    let churn = 0;
    for (const f of selected) if (!current.has(f)) churn += 1;
    for (const f of current) if (!selected.has(f)) churn += 1;
    return churn;
  };
  const benefitOf = (selected: Set<FeatureId>): number => {
    let sum = 0;
    for (const f of selected) sum += benefits[f] ?? 0;
    return sum;
  };
  const lexList = (selected: Set<FeatureId>): FeatureId[] => [...selected].sort(compareIds);
  const lexCompare = (a: readonly FeatureId[], b: readonly FeatureId[]): number => {
    const len = Math.min(a.length, b.length);
    for (let i = 0; i < len; i += 1) {
      const d = compareIds(a[i], b[i]);
      if (d !== 0) return d;
    }
    return a.length - b.length;
  };

  let best: OraclePlan | null = null;
  for (const protocolVersion of protocols) {
    if (!offers.every((o) => o.protocolVersions.includes(protocolVersion))) continue;
    for (let raw = 0; raw < 1 << universe.length; raw += 1) {
      const selected = new Set<FeatureId>();
      for (let i = 0; i < universe.length; i += 1) {
        if ((raw & (1 << i)) !== 0) selected.add(universe[i]);
      }
      // Filter 1: every party must accept the plan.
      let accepted = true;
      for (const offer of offers) {
        for (const f of selected) {
          if (!offer.supportedFeatures.includes(f)) {
            accepted = false;
            break;
          }
        }
        if (!accepted) break;
        for (const f of offer.requiredFeatures ?? []) {
          if (!selected.has(f)) {
            accepted = false;
            break;
          }
        }
        if (!accepted) break;
        for (const c of offer.constraints ?? []) {
          if (!evalRaw(c.expr, selected)) {
            accepted = false;
            break;
          }
        }
        if (!accepted) break;
      }
      if (!accepted) continue;
      // Filter 2: no locked capability may be lost.
      let keepsLocks = true;
      for (const lock of locked) {
        if (!selected.has(lock)) {
          keepsLocks = false;
          break;
        }
      }
      if (!keepsLocks) continue;

      const plan: OraclePlan = {
        features: lexList(selected),
        churn: churnOf(selected),
        benefit: benefitOf(selected),
        protocolVersion,
      };
      if (best === null) {
        best = plan;
        continue;
      }
      if (plan.churn !== best.churn) {
        if (plan.churn < best.churn) best = plan;
        continue;
      }
      if (plan.benefit !== best.benefit) {
        if (plan.benefit > best.benefit) best = plan;
        continue;
      }
      const lex = lexCompare(plan.features, best.features);
      if (lex < 0 || (lex === 0 && compareIds(plan.protocolVersion, best.protocolVersion) < 0)) {
        best = plan;
      }
    }
  }
  return { satisfiable: best !== null, plan: best };
}

function successOf(outcome: RenegotiationOutcome): RenegotiationSuccess {
  assert.equal(outcome.status, 'success', `expected success, got ${outcome.status}`);
  return outcome as RenegotiationSuccess;
}

/* -------------------------------------------------------------------------- */
/* Brief-driven scenarios                                                     */
/* -------------------------------------------------------------------------- */

test('a higher-benefit candidate that deletes an in-use locked capability is excluded', () => {
  const offers: Offer[] = [
    {
      partyId: 'a',
      offerVersion: '1',
      protocolVersions: ['v1'],
      supportedFeatures: ['a', 'b', 'c'],
    },
    {
      partyId: 'b',
      offerVersion: '1',
      protocolVersions: ['v1'],
      supportedFeatures: ['a', 'b', 'c'],
    },
  ];
  const benefits: Record<string, number> = { a: 1, b: 2, c: 10 };
  const input: RenegotiationInput = {
    currentFeatures: ['a', 'b'],
    lockedFeatures: ['a'],
  };

  // The free-benefit optimum ['b','c'] (benefit 12) drops the locked 'a'; it
  // must be rejected. Keeping the current feasible set has churn 0.
  const outcome = successOf(renegotiate(offers, benefits, input));
  assert.deepEqual(outcome.features, ['a', 'b']);
  assert.equal(outcome.changeCount, 0);
  assert.deepEqual(outcome.addedFeatures, []);
  assert.deepEqual(outcome.removedFeatures, []);
  assert.deepEqual(outcome.retainedFeatures, ['a', 'b']);
  // And it still dominates the genuinely-higher-benefit plan under plain
  // negotiation, proving the exclusion changed the answer.
  assert.ok(outcome.totalBenefit < 12);
});

test('without a lock, minimum churn still beats a higher-benefit reshuffle', () => {
  // A new offer removes support for in-use 'a'. Every surviving plan drops it.
  const offers: Offer[] = [
    { partyId: 'a', offerVersion: '2', protocolVersions: ['v1'], supportedFeatures: ['b', 'c'] },
    { partyId: 'b', offerVersion: '1', protocolVersions: ['v1'], supportedFeatures: ['a', 'b', 'c'] },
  ];
  const benefits: Record<string, number> = { a: 1, b: 2, c: 10 };
  const outcome = successOf(
    renegotiate(offers, benefits, { currentFeatures: ['a', 'b'] }),
  );
  // ['b','c'] earns 12 but costs two changes; ['b'] costs one change and wins.
  assert.deepEqual(outcome.features, ['b']);
  assert.equal(outcome.changeCount, 1);
  assert.deepEqual(outcome.removedFeatures, ['a']);
  assert.deepEqual(outcome.addedFeatures, []);
});

test('equal churn resolves by total benefit, then the stable order', () => {
  // A cardinality constraint forces exactly one extra feature on top of the
  // current set. Both additions cost exactly one change, so churn ties and the
  // higher-benefit addition must win.
  const offers: Offer[] = [
    {
      partyId: 'a',
      offerVersion: '1',
      protocolVersions: ['v1'],
      supportedFeatures: ['a', 'b', 'c', 'd'],
      constraints: [{ id: 'one-of-cd', expr: { op: 'exactly', features: ['c', 'd'], count: 1 } }],
    },
    { partyId: 'b', offerVersion: '1', protocolVersions: ['v1'], supportedFeatures: ['a', 'b', 'c', 'd'] },
  ];
  const benefitTie = successOf(
    renegotiate(offers, { a: 1, b: 1, c: 4, d: 9 }, { currentFeatures: ['a', 'b'] }),
  );
  assert.deepEqual(benefitTie.features, ['a', 'b', 'd']);
  assert.equal(benefitTie.changeCount, 1);
  assert.equal(benefitTie.totalBenefit, 11);
  assert.deepEqual(benefitTie.addedFeatures, ['d']);
  assert.deepEqual(benefitTie.removedFeatures, []);

  // Equal churn AND equal benefit -> lexicographically smallest feature list.
  const lexTie = successOf(
    renegotiate(offers, { a: 1, b: 1, c: 7, d: 7 }, { currentFeatures: ['a', 'b'] }),
  );
  assert.deepEqual(lexTie.features, ['a', 'b', 'c']);
  assert.equal(lexTie.changeCount, 1);
  assert.equal(lexTie.totalBenefit, 9);
});

test('an offer that makes a lock unusable returns the conflicting constraints', () => {
  const offers: Offer[] = [
    { partyId: 'a', offerVersion: '2', protocolVersions: ['v1'], supportedFeatures: ['b', 'c'] },
    { partyId: 'b', offerVersion: '1', protocolVersions: ['v1'], supportedFeatures: ['a', 'b', 'c'] },
  ];
  const outcome = renegotiate(offers, { a: 1, b: 1, c: 1 }, {
    currentFeatures: ['a', 'b'],
    lockedFeatures: ['a'],
  });
  assert.equal(outcome.status, 'conflict');
  if (outcome.status !== 'conflict') return;
  assert.equal(outcome.reason, 'locked-feature-unavailable');
  assert.deepEqual(outcome.lockedFeatures, ['a']);
  // The minimal core names both the lock and the support rule that breaks it.
  const ids = outcome.core.map((c) => c.id);
  assert.ok(ids.includes('locked:__renegotiation_locks__:a'));
  assert.ok(ids.includes('support:a:a'));
  // Every core-minus-one variant has a satisfiable witness (minimality).
  assert.equal(outcome.removalWitnesses.length, outcome.core.length);
  for (const member of outcome.core) {
    const witness = outcome.removalWitnesses.find((w) => w.removedConstraintId === member.id);
    assert.ok(witness, `missing witness for ${member.id}`);
  }
});

test('a lock on a feature nobody advertises is a minimal lock conflict', () => {
  const outcome = renegotiate(
    [{ partyId: 'a', offerVersion: '1', protocolVersions: ['v1'], supportedFeatures: ['x'] }],
    { x: 1 },
    { currentFeatures: ['ghost'], lockedFeatures: ['ghost'] },
  );
  assert.equal(outcome.status, 'conflict');
  if (outcome.status !== 'conflict') return;
  assert.equal(outcome.reason, 'locked-feature-unavailable');
  assert.deepEqual(
    outcome.core.map((c) => c.id).sort(),
    ['locked:__renegotiation_locks__:ghost', 'support:a:ghost'].sort(),
  );
});

test('a protocol split after an offer update is reported as a protocol conflict', () => {
  const offers: Offer[] = [
    { partyId: 'a', offerVersion: '1', protocolVersions: ['v1'], supportedFeatures: ['x'] },
    { partyId: 'b', offerVersion: '2', protocolVersions: ['v2'], supportedFeatures: ['x'] },
  ];
  const outcome = renegotiate(offers, { x: 1 }, {
    currentFeatures: ['x'],
    lockedFeatures: ['x'],
  });
  assert.equal(outcome.status, 'conflict');
  if (outcome.status !== 'conflict') return;
  assert.equal(outcome.reason, 'protocol-conflict');
  assert.ok(outcome.core.every((c) => c.kind === 'protocol'));
  assert.ok(outcome.core.length >= 2);
});

/* -------------------------------------------------------------------------- */
/* Budgeted search, resumability and staleness                                */
/* -------------------------------------------------------------------------- */

function wideOffers(): Offer[] {
  const features = Array.from({ length: 10 }, (_, i) => `f${String(i).padStart(2, '0')}`);
  return [
    { partyId: 'a', offerVersion: '1', protocolVersions: ['v1'], supportedFeatures: features },
    {
      partyId: 'b',
      offerVersion: '1',
      protocolVersions: ['v1'],
      supportedFeatures: features.slice(0, 7),
    },
  ];
}

function drain(
  offers: readonly Offer[],
  benefits: Record<string, number>,
  input: RenegotiationInput,
  budget: number,
  resume?: RenegotiationProgress,
): { outcome: RenegotiationOutcome; rounds: number } {
  let outcome = renegotiate(offers, benefits, input, {
    maxSteps: budget,
    ...(resume === undefined ? {} : { resume }),
  });
  let rounds = 1;
  while (outcome.status === 'undetermined' && rounds < 100_000) {
    outcome = renegotiate(offers, benefits, input, {
      maxSteps: budget,
      resume: outcome.progress,
    });
    rounds += 1;
  }
  return { outcome, rounds };
}

test('budgeted renegotiation reaches the exact uninterrupted answer', () => {
  const offers = wideOffers();
  const features = offers[0].supportedFeatures;
  const benefits = Object.fromEntries(features.map((f, i) => [f, ((i * 7) % 11) - 3]));
  const input: RenegotiationInput = {
    currentFeatures: ['f01', 'f03', 'f08'],
    lockedFeatures: ['f03'],
  };

  const uninterrupted = successOf(renegotiate(offers, benefits, input));
  const { outcome, rounds } = drain(offers, benefits, input, 3);
  assert.ok(rounds > 1, 'the budget must actually bite');
  const stepped = successOf(outcome);
  assert.deepEqual(stepped.features, uninterrupted.features);
  assert.equal(stepped.changeCount, uninterrupted.changeCount);
  assert.equal(stepped.totalBenefit, uninterrupted.totalBenefit);
  assert.equal(stepped.search.resumed, true);
});

test('a continuation token is bound to offers, current set and locks', () => {
  const offers = wideOffers();
  const features = offers[0].supportedFeatures;
  const benefits = Object.fromEntries(features.map((f) => [f, 1]));
  const input: RenegotiationInput = {
    currentFeatures: ['f01', 'f03'],
    lockedFeatures: ['f03'],
  };
  const partial = renegotiate(offers, benefits, input, { maxSteps: 2 });
  assert.equal(partial.status, 'undetermined');
  if (partial.status !== 'undetermined') return;
  assert.equal(partial.progress.token, 'capability-negotiation/renegotiation-progress@1');
  assert.match(partial.progress.snapshot, /^[0-9a-f]{64}$/);
  assert.deepEqual(partial.progress.currentFeatures, ['f01', 'f03']);
  assert.deepEqual(partial.progress.lockedFeatures, ['f03']);
  assert.deepEqual(partial.progress.offerVersions, partial.offerVersions);

  // The token survives a JSON round-trip and still completes correctly.
  const roundTripped = JSON.parse(JSON.stringify(partial.progress)) as RenegotiationProgress;
  const { outcome } = drain(offers, benefits, input, 5, roundTripped);
  assert.equal(outcome.status, 'success');
});

test('reusing the old token after changing only the current plan is identified as stale', () => {
  const offers = wideOffers();
  const features = offers[0].supportedFeatures;
  const benefits = Object.fromEntries(features.map((f) => [f, 1]));
  const input: RenegotiationInput = {
    currentFeatures: ['f01', 'f03'],
    lockedFeatures: ['f03'],
  };
  const partial = renegotiate(offers, benefits, input, { maxSteps: 2 });
  assert.equal(partial.status, 'undetermined');
  if (partial.status !== 'undetermined') return;

  // Only the current plan changes; offers and locks are untouched.
  const changedPlan: RenegotiationInput = {
    currentFeatures: ['f02', 'f03'],
    lockedFeatures: ['f03'],
  };
  assert.throws(
    () => renegotiate(offers, benefits, changedPlan, { resume: partial.progress }),
    (error: unknown) => {
      assert.ok(error instanceof StaleProgressError);
      assert.equal(error.expectedSnapshot, partial.progress.snapshot);
      return true;
    },
  );

  // Changing the locks alone is likewise stale.
  const changedLocks: RenegotiationInput = {
    currentFeatures: ['f01', 'f03'],
    lockedFeatures: ['f01'],
  };
  assert.throws(
    () => renegotiate(offers, benefits, changedLocks, { resume: partial.progress }),
    StaleProgressError,
  );

  // A fresh solve against the changed plan works and is itself correct.
  const fresh = successOf(renegotiate(offers, benefits, changedPlan));
  assert.ok(fresh.features.includes('f03'));
});

test('a new offer round invalidates the old continuation token', () => {
  const offers = wideOffers();
  const features = offers[0].supportedFeatures;
  const benefits = Object.fromEntries(features.map((f) => [f, 1]));
  const input: RenegotiationInput = {
    currentFeatures: ['f01', 'f03'],
    lockedFeatures: ['f03'],
  };
  const partial = renegotiate(offers, benefits, input, { maxSteps: 2 });
  assert.equal(partial.status, 'undetermined');
  if (partial.status !== 'undetermined') return;

  const updated: Offer[] = [
    offers[0],
    { ...offers[1], offerVersion: '2', supportedFeatures: features.slice(0, 5) },
  ];
  assert.throws(
    () => renegotiate(updated, benefits, input, { resume: partial.progress }),
    StaleProgressError,
  );

  // Explicit restart discards the token and solves the current offers.
  const restarted = renegotiate(updated, benefits, input, {
    resume: partial.progress,
    staleProgress: 'restart',
  });
  assert.equal(restarted.status, 'success');
  if (restarted.status !== 'success') return;
  assert.equal(restarted.search.resumed, false);
  assert.deepEqual(restarted.offerVersions, { a: '1', b: '2' });
});

test('foreign and malformed renegotiation tokens are rejected as invalid', () => {
  const offers = wideOffers();
  const features = offers[0].supportedFeatures;
  const benefits = Object.fromEntries(features.map((f) => [f, 1]));
  const input: RenegotiationInput = { currentFeatures: ['f01'] };

  const foreign = { token: 'other-module', snapshot: '0'.repeat(64), explored: 0 } as unknown as RenegotiationProgress;
  assert.throws(
    () => renegotiate(offers, benefits, input, { resume: foreign }),
    InvalidProgressError,
  );
  assert.throws(
    () => renegotiate(offers, benefits, input, { resume: null as never }),
    InvalidProgressError,
  );

  // A structurally valid token with a tampered snapshot is stale, not invalid.
  const partial = renegotiate(offers, benefits, input, { maxSteps: 2 });
  if (partial.status !== 'undetermined') throw new Error('expected undetermined');
  const tampered = JSON.parse(JSON.stringify(partial.progress)) as RenegotiationProgress;
  (tampered as { snapshot: string }).snapshot = 'f'.repeat(64);
  assert.throws(
    () => renegotiate(offers, benefits, input, { resume: tampered }),
    StaleProgressError,
  );
});

/* -------------------------------------------------------------------------- */
/* Session integration                                                        */
/* -------------------------------------------------------------------------- */

test('session.renegotiate uses the latest offer round and tracks offer changes', () => {
  const session = new NegotiationSession({
    offers: [
      { partyId: 'a', offerVersion: '1', protocolVersions: ['v1'], supportedFeatures: ['a', 'b', 'c'] },
      { partyId: 'b', offerVersion: '1', protocolVersions: ['v1'], supportedFeatures: ['a', 'b', 'c'] },
    ],
    benefits: { a: 1, b: 2, c: 10 },
  });

  const first = successOf(
    session.renegotiate({ currentFeatures: ['a', 'b'], lockedFeatures: ['a'] }),
  );
  assert.deepEqual(first.features, ['a', 'b']);
  assert.deepEqual(first.offerVersions, { a: '1', b: '1' });

  // New round drops the locked capability -> conflict naming the new offer.
  session.updateOffer({
    partyId: 'a',
    offerVersion: '2',
    protocolVersions: ['v1'],
    supportedFeatures: ['b', 'c'],
  });
  const conflict = session.renegotiate({
    currentFeatures: ['a', 'b'],
    lockedFeatures: ['a'],
  });
  assert.equal(conflict.status, 'conflict');
  if (conflict.status !== 'conflict') return;
  assert.equal(conflict.reason, 'locked-feature-unavailable');
  assert.deepEqual(conflict.offerVersions, { a: '2', b: '1' });

  // Releasing the lock lets the session settle on a minimum-churn plan.
  const settled = successOf(session.renegotiate({ currentFeatures: ['a', 'b'] }));
  assert.deepEqual(settled.features, ['b']);
  assert.equal(settled.changeCount, 1);
});

test('session rejects a stale token after the current plan changes', () => {
  const session = new NegotiationSession({
    offers: wideOffers(),
    benefits: Object.fromEntries(wideOffers()[0].supportedFeatures.map((f) => [f, 1])),
  });
  const partial = session.renegotiate(
    { currentFeatures: ['f01', 'f03'], lockedFeatures: ['f03'] },
    { maxSteps: 2 },
  );
  assert.equal(partial.status, 'undetermined');
  if (partial.status !== 'undetermined') return;

  assert.throws(
    () =>
      session.renegotiate(
        { currentFeatures: ['f02', 'f03'], lockedFeatures: ['f03'] },
        { resume: partial.progress },
      ),
    StaleProgressError,
  );
});

/* -------------------------------------------------------------------------- */
/* Validation and exhaustive correctness                                      */
/* -------------------------------------------------------------------------- */

test('rejects malformed renegotiation inputs', () => {
  const offers: Offer[] = [
    { partyId: 'a', offerVersion: '1', protocolVersions: ['v1'], supportedFeatures: ['x'] },
  ];
  assert.throws(
    () => renegotiate(offers, { x: 1 }, { currentFeatures: 'x' as never }),
    NegotiationInputError,
  );
  assert.throws(
    () => renegotiate(offers, { x: 1 }, { currentFeatures: [1] as never }),
    NegotiationInputError,
  );
  assert.throws(
    () => renegotiate(offers, { x: 1 }, { currentFeatures: ['x'], lockedFeatures: [null] as never }),
    NegotiationInputError,
  );
  assert.throws(
    () => renegotiate(offers, { x: 1 }, { currentFeatures: ['x'] }, { maxSteps: 0 }),
    NegotiationInputError,
  );
});

test('renegotiation success outcomes pass the independent outcome verifier', () => {
  const offers: Offer[] = [
    {
      partyId: 'a',
      offerVersion: '1',
      protocolVersions: ['v1'],
      supportedFeatures: ['a', 'b', 'c'],
      constraints: [
        {
          id: 'b-needs-c',
          expr: {
            op: 'or',
            args: [
              { op: 'not', arg: { op: 'feature', feature: 'b' } },
              { op: 'feature', feature: 'c' },
            ],
          },
        },
      ],
    },
    { partyId: 'b', offerVersion: '1', protocolVersions: ['v1'], supportedFeatures: ['a', 'b', 'c'] },
  ];
  const benefits = { a: 1, b: 4, c: 2 };
  const outcome = successOf(
    renegotiate(offers, benefits, { currentFeatures: ['a'], lockedFeatures: ['a'] }),
  );
  const report = verifySuccessOutcome(outcome, offers, benefits);
  assert.deepEqual(report.errors, []);
});

test('exhaustive cross-check: engine ordering matches the brute-force oracle', () => {
  let seed = 991;
  const rand = (n: number): number => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  const universe = ['a', 'b', 'c', 'd', 'e'];

  let checked = 0;
  let conflicts = 0;
  for (let trial = 0; trial < 240; trial += 1) {
    // Broad support keeps most instances feasible while still exercising the
    // constraint language; one party occasionally drops a feature.
    const offers: Offer[] = Array.from({ length: 1 + rand(3) }, (_, p) => ({
      partyId: `p${p}`,
      offerVersion: '1',
      protocolVersions: rand(3) === 0 ? ['v1'] : ['v1', 'v2'],
      supportedFeatures: universe.filter(() => rand(6) !== 0),
      requiredFeatures: [] as string[],
      constraints: Array.from({ length: rand(2) }, (_, c) => ({
        id: `c${c}`,
        expr: {
          op: rand(2) === 0 ? 'atMost' : 'atLeast',
          features: universe.filter(() => rand(2) === 0),
          count: rand(3),
        } as never,
      })),
    }));
    const benefits: Record<string, number> = {};
    for (const f of universe) benefits[f] = rand(7) - 2;

    // Draw current/locked features from what every party supports, so locks
    // are usually satisfiable and the cross-check concentrates on the ordering.
    const common = universe.filter((f) => offers.every((o) => o.supportedFeatures.includes(f)));
    const currentFeatures = common.filter(() => rand(3) === 0);
    const lockedFeatures = currentFeatures.filter(() => rand(2) === 0);
    const input: RenegotiationInput = { currentFeatures, lockedFeatures };

    const expected = referenceRenegotiate(offers, benefits, input);
    const actual = renegotiate(offers, benefits, input);

    if (!expected.satisfiable) {
      assert.equal(actual.status, 'conflict', `trial ${trial}: expected a conflict`);
      conflicts += 1;
      continue;
    }
    assert.equal(actual.status, 'success', `trial ${trial}: expected success`);
    if (actual.status !== 'success' || expected.plan === null) continue;
    assert.deepEqual(actual.features, expected.plan.features, `features differ trial ${trial}`);
    assert.equal(actual.changeCount, expected.plan.churn, `churn differs trial ${trial}`);
    assert.equal(actual.totalBenefit, expected.plan.benefit, `benefit differs trial ${trial}`);
    assert.equal(actual.protocolVersion, expected.plan.protocolVersion, `protocol differs trial ${trial}`);
    checked += 1;
  }
  assert.ok(checked >= 150, `expected many feasible trials, saw ${checked}`);
  assert.ok(conflicts > 0, 'expected at least a few conflict trials');
});

test('every small budget reproduces the uninterrupted renegotiation answer', () => {
  const offers = wideOffers();
  const features = offers[0].supportedFeatures;
  const benefits = Object.fromEntries(features.map((f, i) => [f, i + 1]));
  const input: RenegotiationInput = {
    currentFeatures: ['f02', 'f05', 'f09'],
    lockedFeatures: ['f05'],
  };
  const uninterrupted = renegotiate(offers, benefits, input);
  for (let budget = 1; budget <= 8; budget += 1) {
    const { outcome } = drain(offers, benefits, input, budget);
    assert.equal(outcome.status, uninterrupted.status, `status differs at budget ${budget}`);
    if (outcome.status === 'success' && uninterrupted.status === 'success') {
      assert.deepEqual(outcome.features, uninterrupted.features, `features differ at budget ${budget}`);
      assert.equal(outcome.changeCount, uninterrupted.changeCount);
    }
  }
});

test('a lock conflict reached under a tight budget resumes to the same minimal core', () => {
  // A broken lock forces a feature-dimension MUS that takes multiple SAT
  // checks, so a one-node budget must pause in the core phase and then resume
  // to the identical uninterrupted conflict. Party 'b' vetoes in-use 'p'; the
  // lock (not an offer requirement) is what keeps demanding it, so the minimal
  // core names the lock and the support rule.
  const features = ['p', 'q', 'r', 's', 't'];
  const offers: Offer[] = [
    {
      partyId: 'a',
      offerVersion: '1',
      protocolVersions: ['v1'],
      supportedFeatures: features,
      constraints: [
        {
          id: 'p-implies-q',
          expr: {
            op: 'or',
            args: [
              { op: 'not', arg: { op: 'feature', feature: 'p' } },
              { op: 'feature', feature: 'q' },
            ],
          },
        },
      ],
    },
    {
      partyId: 'b',
      offerVersion: '1',
      protocolVersions: ['v1'],
      supportedFeatures: ['q', 'r', 's', 't'],
      constraints: [
        {
          id: 'r-excludes-p',
          expr: {
            op: 'or',
            args: [
              { op: 'not', arg: { op: 'feature', feature: 'r' } },
              { op: 'not', arg: { op: 'feature', feature: 'p' } },
            ],
          },
        },
      ],
    },
  ];
  const benefits = Object.fromEntries(features.map((f) => [f, 1]));
  const input: RenegotiationInput = {
    currentFeatures: ['p', 'r'],
    lockedFeatures: ['p'],
  };

  const full = renegotiate(offers, benefits, input);
  assert.equal(full.status, 'conflict');
  if (full.status !== 'conflict') return;
  assert.equal(full.reason, 'locked-feature-unavailable');
  assert.ok(full.core.some((c) => c.id === 'locked:__renegotiation_locks__:p'));

  const { outcome, rounds } = drain(offers, benefits, input, 1);
  assert.ok(rounds > 1, 'a one-node budget must require multiple rounds');
  assert.equal(outcome.status, 'conflict');
  if (outcome.status !== 'conflict') return;
  assert.equal(outcome.reason, 'locked-feature-unavailable');
  assert.deepEqual(
    outcome.core.map((c) => c.id),
    full.core.map((c) => c.id),
  );
  assert.deepEqual(outcome.removalWitnesses, full.removalWitnesses);
  assert.equal(outcome.search.resumed, true);
});
