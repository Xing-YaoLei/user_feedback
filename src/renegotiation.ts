/**
 * Smooth re-negotiation.
 *
 * Given the latest round of offers plus the deployment context (the feature
 * set currently enabled and the features temporarily locked), choose the plan
 * that every party accepts while preferring, in strict priority order:
 *
 *   1. feasibility: every lock stays enabled and every offer rule holds,
 *   2. minimum churn: fewest additions + removals against the current set,
 *   3. maximum total benefit among minimum-churn plans,
 *   4. the existing deterministic tie-break (smallest ascending feature list,
 *      then smallest common protocol version).
 *
 * A candidate with a higher benefit that deletes an in-use (locked) capability
 * is therefore rejected. When a lock cannot continue under the new offers the
 * returned conflict names the exact minimal rules responsible.
 *
 * Like the plain driver, this search is an explicit stack machine advanced one
 * node at a time, so step budgets are exact and every continuation token is
 * replayable. A token is bound to the offer snapshot *and* the current set and
 * the locks: changing any of them makes reuse fail with `StaleProgressError`.
 */

import { createHash } from 'node:crypto';

import type {
  CoreConstraint,
  FeatureId,
  Offer,
  ProtocolVersion,
  RemovalWitness,
  RenegotiationConflict,
  RenegotiationInput,
  RenegotiationOutcome,
  RenegotiationProgress,
  RenegotiationSolveOptions,
  RenegotiationSuccess,
  SearchSummary,
} from './types.ts';
import {
  compareIds,
  normalizeRequest,
  type NormalizedRequest,
} from './normalize.ts';
import {
  commonProtocols,
  maskFromString,
  maskToString,
  toCoreConstraint,
  type Problem,
  type ProtocolRule,
  type FeatureRule,
  type RuleRef,
} from './problem.ts';
import {
  buildSpace,
  fullySatisfies,
  partialFeasible,
  selectedFeatures,
  compareFeatureSets,
  type DecisionSpace,
} from './search.ts';
import {
  createMus,
  stepMus,
  serializeMus,
  restoreMus,
  finishedCoreIds,
  type MusState,
} from './mus.ts';
import { buildSuccessOutcome } from './core.ts';
import {
  InvalidProgressError,
  NegotiationInputError,
  StaleProgressError,
} from './errors.ts';

const RENEGOTIATION_TOKEN = 'capability-negotiation/renegotiation-progress@1' as const;
const LOCK_PARTY = '__renegotiation_locks__' as const;
const LOCK_RULE_PREFIX = `locked:${LOCK_PARTY}:` as const;

/* -------------------------------------------------------------------------- */
/* Input validation                                                           */
/* -------------------------------------------------------------------------- */

interface NormalizedRenegotiationInput {
  readonly request: NormalizedRequest;
  readonly current: readonly FeatureId[];
  readonly locked: readonly FeatureId[];
}

function assertFeatureList(value: unknown, what: string): FeatureId[] {
  if (!Array.isArray(value)) {
    throw new NegotiationInputError(`${what} must be an array of feature ids.`);
  }
  const seen = new Set<FeatureId>();
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0) {
      throw new NegotiationInputError(`${what} entries must be non-empty strings.`);
    }
    seen.add(entry);
  }
  return [...seen].sort(compareIds);
}

export function normalizeRenegotiationInput(
  offers: readonly Offer[],
  benefits: Readonly<Record<FeatureId, number>>,
  input: RenegotiationInput,
): NormalizedRenegotiationInput {
  if (input === null || typeof input !== 'object') {
    throw new NegotiationInputError('renegotiate requires a currentFeatures/lockedFeatures input object.');
  }
  const request = normalizeRequest(offers, benefits);
  const current = assertFeatureList(input.currentFeatures, 'currentFeatures');
  const locked =
    input.lockedFeatures === undefined ? [] : assertFeatureList(input.lockedFeatures, 'lockedFeatures');
  return Object.freeze({
    request,
    current: Object.freeze(current),
    locked: Object.freeze(locked),
  });
}

/* -------------------------------------------------------------------------- */
/* Augmented problem: lock rules + a decision universe covering the context   */
/* -------------------------------------------------------------------------- */

/**
 * Build the problem searched by a renegotiation. It extends the ordinary
 * compiled problem in two ways:
 *
 *  - the universe also contains every current/locked feature, so a lock on a
 *    feature no party currently advertises becomes a real (unsatisfiable)
 *    decision instead of an implicitly false variable;
 *  - each locked feature contributes an individually identifiable
 *    `locked:<lock>:<feature>` requirement, which lets the MUS diagnose the
 *    exact lock that can no longer be honored.
 */
function buildRenegotiationProblem(input: NormalizedRenegotiationInput): Problem {
  const { request } = input;

  const featureUniverse = [...new Set([...request.featureUniverse, ...input.current, ...input.locked])].sort(
    compareIds,
  );
  const bits = new Map<FeatureId, bigint>();
  featureUniverse.forEach((feature, index) => {
    bits.set(feature, 1n << BigInt(index));
  });

  const protocolRules: ProtocolRule[] = [];
  const featureRules: FeatureRule[] = [];
  const rules: RuleRef[] = [];

  const addFeatureRule = (rule: FeatureRule): void => {
    featureRules.push(rule);
    rules.push({ id: rule.id, partyId: rule.partyId, kind: rule.kind, feature: rule });
  };

  for (const offer of request.offers) {
    const protocolRule: ProtocolRule = Object.freeze({
      id: `protocol:${offer.partyId}`,
      partyId: offer.partyId,
      allowed: Object.freeze([...offer.protocolVersions]),
      allowedSet: new Set(offer.protocolVersions),
    });
    protocolRules.push(protocolRule);
    rules.push({
      id: protocolRule.id,
      partyId: protocolRule.partyId,
      kind: 'protocol',
      protocol: protocolRule,
    });

    for (const constraint of offer.constraints) {
      addFeatureRule(
        Object.freeze({
          id: `constraint:${offer.partyId}:${constraint.id}`,
          partyId: offer.partyId,
          kind: 'custom' as const,
          description: constraint.description ?? `Constraint ${JSON.stringify(constraint.id)} from ${JSON.stringify(offer.partyId)}.`,
          expr: constraint.expr,
          sourceId: constraint.id,
        }),
      );
    }

    for (const feature of offer.requiredFeatures) {
      addFeatureRule(
        Object.freeze({
          id: `required:${offer.partyId}:${feature}`,
          partyId: offer.partyId,
          kind: 'required' as const,
          description: `Party ${JSON.stringify(offer.partyId)} requires feature ${JSON.stringify(feature)}.`,
          expr: Object.freeze({ op: 'feature' as const, feature }),
        }),
      );
    }
  }

  for (const feature of featureUniverse) {
    for (const offer of request.offers) {
      if (offer.supportedFeatures.includes(feature)) continue;
      addFeatureRule(
        Object.freeze({
          id: `support:${offer.partyId}:${feature}`,
          partyId: offer.partyId,
          kind: 'support' as const,
          description: `Party ${JSON.stringify(offer.partyId)} does not support feature ${JSON.stringify(
            feature,
          )}, so it cannot be enabled.`,
          expr: Object.freeze({
            op: 'not' as const,
            arg: Object.freeze({ op: 'feature' as const, feature }),
          }),
        }),
      );
    }
  }

  for (const feature of input.locked) {
    addFeatureRule(
      Object.freeze({
        id: `${LOCK_RULE_PREFIX}${feature}`,
        partyId: LOCK_PARTY,
        kind: 'required' as const,
        description: `Feature ${JSON.stringify(feature)} is locked by an in-flight session and must stay enabled.`,
        expr: Object.freeze({ op: 'feature' as const, feature }),
      }),
    );
  }

  rules.sort((a, b) => compareIds(a.id, b.id));
  const ruleById = new Map(rules.map((rule) => [rule.id, rule] as const));

  const protocolUnion = new Set<ProtocolVersion>();
  for (const offer of request.offers) {
    for (const version of offer.protocolVersions) protocolUnion.add(version);
  }

  const augmentedRequest: NormalizedRequest = Object.freeze({
    offers: request.offers,
    featureUniverse: Object.freeze(featureUniverse),
    featureIndex: new Map(featureUniverse.map((f, i) => [f, i] as const)),
    benefits: request.benefits,
    snapshot: request.snapshot,
    offerVersions: request.offerVersions,
  });

  return {
    request: augmentedRequest,
    protocolRules,
    featureRules,
    rules,
    ruleById,
    ruleIds: rules.map((rule) => rule.id),
    bits,
    globalProtocols: [...protocolUnion].sort(compareIds),
    benefitOf: (feature) => request.benefits[feature] ?? 0,
  };
}

/**
 * Digest binding a continuation token to the exact offers, current set and
 * locks. Any change to one of them changes the digest and invalidates reuse.
 */
function renegotiationSnapshot(
  input: NormalizedRenegotiationInput,
  problem: Problem,
): string {
  const canonical = {
    offersSnapshot: problem.request.snapshot,
    currentFeatures: input.current,
    lockedFeatures: input.locked,
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/* -------------------------------------------------------------------------- */
/* Churn-minimizing optimizer                                                 */
/* -------------------------------------------------------------------------- */

interface ReneFrame {
  depth: number;
  mask: bigint;
  /** 0 = include pending, 1 = exclude pending, 2 = both done. */
  nextBranch: 0 | 1 | 2;
}

interface ReneOptimizeState {
  space: DecisionSpace;
  /** Features that remain decidable; every other feature is fixed false. */
  decidable: ReadonlySet<FeatureId>;
  stack: ReneFrame[];
  bestFeatures: FeatureId[] | null;
  bestChangeCount: number | null;
  bestBenefit: number | null;
  done: boolean;
}

function createReneOptimizeState(space: DecisionSpace): ReneOptimizeState {
  return {
    space,
    decidable: new Set(space.order),
    stack: [{ depth: 0, mask: 0n, nextBranch: 0 }],
    bestFeatures: null,
    bestChangeCount: null,
    bestBenefit: null,
    done: false,
  };
}

/** Symmetric-difference distance against the current deployment set. */
function changeCount(features: readonly FeatureId[], current: ReadonlySet<FeatureId>): number {
  let changes = 0;
  const selected = new Set(features);
  for (const feature of features) {
    if (!current.has(feature)) changes += 1;
  }
  for (const feature of current) {
    if (!selected.has(feature)) changes += 1;
  }
  return changes;
}

/**
 * Lower bound on the churn any completion of `mask` at `depth` can reach:
 *
 *  - decisions already taken (decision features before `depth`) contribute
 *    exactly the additions/removals they imply — an undecided feature
 *    contributes nothing because it can still be set to match the current
 *    deployment;
 *  - current features excluded from the decision space are fixed off, so each
 *    is a forced removal, counted once.
 *
 * This makes pruning exact: a branch is cut only when even its churn-optimal
 * completion cannot beat the incumbent.
 */
function forcedChanges(
  space: DecisionSpace,
  mask: bigint,
  depth: number,
  current: ReadonlySet<FeatureId>,
  decidable: ReadonlySet<FeatureId>,
): number {
  let changes = 0;
  for (let i = 0; i < depth; i += 1) {
    const feature = space.order[i];
    const enabled = (mask & space.bits.get(feature)!) !== 0n;
    if (enabled !== current.has(feature)) changes += 1;
  }
  // `space.order` only ever contains decidable features, so the loop above
  // never touches the permanently-off current features counted here.
  for (const feature of current) {
    if (!decidable.has(feature)) changes += 1;
  }
  return changes;
}

function leafBenefit(problem: Problem, mask: bigint): number {
  let benefit = 0;
  for (const feature of problem.request.featureUniverse) {
    if ((mask & problem.bits.get(feature)!) !== 0n) {
      benefit += problem.benefitOf(feature);
    }
  }
  return benefit;
}

function consider(
  problem: Problem,
  state: ReneOptimizeState,
  mask: bigint,
  current: ReadonlySet<FeatureId>,
): void {
  const features = selectedFeatures(problem, mask);
  const churn = changeCount(features, current);
  const benefit = leafBenefit(problem, mask);

  if (state.bestChangeCount === null) {
    state.bestChangeCount = churn;
    state.bestBenefit = benefit;
    state.bestFeatures = features;
    return;
  }
  // 1. minimum churn, 2. maximum benefit, 3. lexicographically smallest list.
  if (churn < state.bestChangeCount) {
    state.bestChangeCount = churn;
    state.bestBenefit = benefit;
    state.bestFeatures = features;
    return;
  }
  if (churn > state.bestChangeCount) return;
  if (state.bestBenefit !== null && benefit > state.bestBenefit) {
    state.bestBenefit = benefit;
    state.bestFeatures = features;
    return;
  }
  if (state.bestBenefit !== null && benefit < state.bestBenefit) return;
  if (state.bestFeatures !== null && compareFeatureSets(features, state.bestFeatures) < 0) {
    state.bestFeatures = features;
  }
}

/**
 * Perform exactly one unit of churn-minimizing search.
 */
function advanceReneOptimize(
  problem: Problem,
  state: ReneOptimizeState,
  current: ReadonlySet<FeatureId>,
): 'node' | 'leaf' | 'done' {
  const { space } = state;
  const n = space.order.length;

  while (state.stack.length > 0) {
    const frame = state.stack[state.stack.length - 1];

    if (frame.depth === n) {
      state.stack.pop();
      if (fullySatisfies(space, frame.mask)) {
        consider(problem, state, frame.mask, current);
        return 'leaf';
      }
      return 'node';
    }

    if (frame.nextBranch >= 2) {
      state.stack.pop();
      return 'node';
    }

    const feature = space.order[frame.depth];
    const branch = frame.nextBranch;
    frame.nextBranch = (frame.nextBranch + 1) as 1 | 2;
    const bit = space.bits.get(feature)!;
    const depth = frame.depth + 1;

    // Include branch first; branch order never changes the accepted optimum.
    if (branch === 0) {
      const mask = frame.mask | bit;
      if (partialFeasible(space, mask, depth) && !churnPrunes(state, mask, depth, current)) {
        state.stack.push({ depth, mask, nextBranch: 0 });
      }
      return 'node';
    }

    if (!churnPrunes(state, frame.mask, depth, current)) {
      state.stack.push({ depth, mask: frame.mask, nextBranch: 0 });
    }
    return 'node';
  }

  state.done = true;
  return 'done';
}

function churnPrunes(
  state: ReneOptimizeState,
  mask: bigint,
  depth: number,
  current: ReadonlySet<FeatureId>,
): boolean {
  if (state.bestChangeCount === null) return false;
  return forcedChanges(state.space, mask, depth, current, state.decidable) > state.bestChangeCount;
}

/* -------------------------------------------------------------------------- */
/* Driver                                                                     */
/* -------------------------------------------------------------------------- */

type RenePhase = 'optimize' | 'core';

interface ReneDriverState {
  phase: RenePhase;
  explored: number;
  optimize: ReneOptimizeState | null;
  mus: MusState | null;
}

interface ReneContext {
  input: NormalizedRenegotiationInput;
  problem: Problem;
  snapshot: string;
  currentSet: ReadonlySet<FeatureId>;
  space: DecisionSpace;
}

function initialReneState(context: ReneContext): ReneDriverState {
  const { problem, space } = context;
  if (commonProtocols(problem, new Set(problem.ruleIds)).length === 0) {
    return { phase: 'core', explored: 0, optimize: null, mus: createMus(problem, 'protocol') };
  }
  return {
    phase: 'optimize',
    explored: 0,
    optimize: createReneOptimizeState(space),
    mus: null,
  };
}

/** Normalize and bind a renegotiation request against its inputs. */
export function renegotiate(
  offers: readonly Offer[],
  benefits: Readonly<Record<FeatureId, number>>,
  input: RenegotiationInput,
  options: RenegotiationSolveOptions = {},
): RenegotiationOutcome {
  const normalized = normalizeRenegotiationInput(offers, benefits, input);
  return solveRenegotiation(normalized, options);
}

function normalizeReneBudget(maxSteps: number | undefined): number {
  if (maxSteps === undefined) return 200_000;
  if (!Number.isInteger(maxSteps) || maxSteps < 1) {
    throw new NegotiationInputError('maxSteps must be a positive integer when provided.');
  }
  return maxSteps;
}

function solveRenegotiation(
  input: NormalizedRenegotiationInput,
  options: RenegotiationSolveOptions,
): RenegotiationOutcome {
  const maxSteps = normalizeReneBudget(options.maxSteps);
  const problem = buildRenegotiationProblem(input);
  const snapshot = renegotiationSnapshot(input, problem);
  const currentSet = new Set(input.current);
  const space = buildSpace(problem, new Set(problem.featureRules.map((rule) => rule.id)), problem.request.featureUniverse);
  const context: ReneContext = { input, problem, snapshot, currentSet, space };

  let resume = options.resume;
  if (resume !== undefined) {
    validateReneEnvelope(resume);
    if (resume.snapshot !== snapshot) {
      if (options.staleProgress === 'restart') {
        resume = undefined;
      } else {
        throw new StaleProgressError(resume.snapshot, snapshot);
      }
    }
  }
  const resumed = resume !== undefined;

  const state: ReneDriverState =
    resume !== undefined ? restoreReneProgress(context, resume) : initialReneState(context);

  let spent = 0;
  while (true) {
    if (state.phase === 'optimize') {
      const optimize = state.optimize!;
      if (!optimize.done) {
        if (spent >= maxSteps) break;
        advanceReneOptimize(problem, optimize, currentSet);
        state.explored += 1;
        spent += 1;
        continue;
      }
      if (optimize.bestFeatures !== null) {
        return buildReneSuccess(context, optimize, {
          explored: state.explored,
          exhaustedBudget: false,
          resumed,
          phase: 'complete',
        });
      }
      // No churn-feasible assignment: diagnose the minimal conflict.
      state.phase = 'core';
      state.optimize = null;
      state.mus = createMus(problem, 'feature');
      continue;
    }

    const mus = state.mus!;
    if (!mus.done) {
      if (spent >= maxSteps) break;
      const nodes = stepMus(problem, mus);
      state.explored += nodes;
      spent += nodes;
      continue;
    }
    return buildReneConflict(context, mus, {
      explored: state.explored,
      exhaustedBudget: false,
      resumed,
      phase: 'complete',
    });
  }

  return buildReneUndetermined(context, serializeReneProgress(context, state), {
    explored: state.explored,
    exhaustedBudget: true,
    resumed,
    phase: state.phase === 'optimize' ? 'optimize' : 'unsatisfiable-core',
  });
}

/* -------------------------------------------------------------------------- */
/* Outcomes                                                                   */
/* -------------------------------------------------------------------------- */

function buildReneSuccess(
  context: ReneContext,
  optimize: ReneOptimizeState,
  search: SearchSummary,
): RenegotiationSuccess {
  const { problem, input } = context;
  const features = optimize.bestFeatures!;
  const benefit = optimize.bestBenefit ?? 0;
  const base = buildSuccessOutcome(problem, features, benefit, search);

  const selected = new Set(features);
  const currentSet = new Set(input.current);
  const addedFeatures = features.filter((feature) => !currentSet.has(feature));
  const removedFeatures = input.current.filter((feature) => !selected.has(feature));
  const retainedFeatures = features.filter((feature) => currentSet.has(feature));

  return {
    status: 'success',
    offerVersions: base.offerVersions,
    offersFingerprint: base.offersFingerprint,
    protocolVersion: base.protocolVersion,
    features: base.features,
    totalBenefit: base.totalBenefit,
    addedFeatures,
    removedFeatures,
    retainedFeatures,
    changeCount: addedFeatures.length + removedFeatures.length,
    featureBenefits: base.featureBenefits,
    parties: base.parties,
    search: base.search,
  };
}

function buildReneConflict(
  context: ReneContext,
  mus: MusState,
  search: SearchSummary,
): RenegotiationConflict {
  const { problem, input, snapshot } = context;
  const coreIds = finishedCoreIds(mus);
  const core: CoreConstraint[] = coreIds.map((id) => {
    const rule = problem.ruleById.get(id);
    if (rule === undefined) throw new Error(`Internal error: unknown rule ${id}.`);
    return toCoreConstraint(rule);
  });
  const removalWitnesses: RemovalWitness[] = coreIds.map((id) => {
    const witness = mus.witnesses.get(id);
    if (witness === undefined) {
      throw new Error(`Internal error: no removal witness for ${id}.`);
    }
    return { removedConstraintId: id, witness };
  });

  let reason: RenegotiationConflict['reason'];
  if (coreIds.every((id) => id.startsWith('protocol:'))) {
    reason = 'protocol-conflict';
  } else if (coreIds.some((id) => id.startsWith(LOCK_RULE_PREFIX))) {
    reason = 'locked-feature-unavailable';
  } else {
    reason = 'unsatisfiable';
  }

  return {
    status: 'conflict',
    offerVersions: problem.request.offerVersions,
    offersFingerprint: snapshot,
    reason,
    lockedFeatures: [...input.locked],
    core,
    removalWitnesses,
    search,
  };
}

function buildReneUndetermined(
  context: ReneContext,
  progress: RenegotiationProgress,
  search: SearchSummary,
): RenegotiationOutcome {
  return {
    status: 'undetermined',
    offerVersions: context.problem.request.offerVersions,
    offersFingerprint: context.snapshot,
    progress,
    search,
  };
}

/* -------------------------------------------------------------------------- */
/* Progress serialization / restore                                           */
/* -------------------------------------------------------------------------- */

function serializeReneProgress(
  context: ReneContext,
  state: ReneDriverState,
): RenegotiationProgress {
  const { input, problem, snapshot } = context;
  const optimize = state.optimize;
  return {
    token: RENEGOTIATION_TOKEN,
    snapshot,
    offerVersions: problem.request.offerVersions,
    currentFeatures: [...input.current],
    lockedFeatures: [...input.locked],
    explored: state.explored,
    phase: state.phase,
    optimize:
      optimize === null
        ? null
        : {
            stack: optimize.stack.map((frame) => ({
              depth: frame.depth,
              mask: maskToString(frame.mask),
              nextBranch: frame.nextBranch,
            })),
            bestFeatures: optimize.bestFeatures === null ? null : [...optimize.bestFeatures],
            bestChangeCount: optimize.bestChangeCount,
            bestBenefit: optimize.bestBenefit,
            complete: optimize.done,
          },
    mus: state.mus === null ? null : serializeMus(state.mus, problem),
  };
}

function restoreReneProgress(
  context: ReneContext,
  progress: RenegotiationProgress,
): ReneDriverState {
  validateReneEnvelope(progress);
  if (progress.snapshot !== context.snapshot) {
    throw new StaleProgressError(progress.snapshot, context.snapshot);
  }
  if (progress.phase === 'optimize') {
    const serialized = progress.optimize!;
    const state = createReneOptimizeState(context.space);
    state.stack.length = 0;
    for (const frame of serialized.stack) {
      state.stack.push({
        depth: frame.depth,
        mask: maskFromString(frame.mask),
        nextBranch: frame.nextBranch,
      });
    }
    state.bestFeatures = serialized.bestFeatures === null ? null : [...serialized.bestFeatures];
    state.bestChangeCount = serialized.bestChangeCount;
    state.bestBenefit = serialized.bestBenefit;
    state.done = serialized.complete;
    return { phase: 'optimize', explored: progress.explored, optimize: state, mus: null };
  }

  const mus = restoreMus(context.problem, progress.mus!);
  return { phase: 'core', explored: progress.explored, optimize: null, mus };
}

function validateReneEnvelope(progress: RenegotiationProgress): void {
  if (progress === null || typeof progress !== 'object') {
    throw new InvalidProgressError('renegotiation resume must be a progress object.');
  }
  if (progress.token !== RENEGOTIATION_TOKEN) {
    throw new InvalidProgressError(
      `Unknown renegotiation progress token ${JSON.stringify((progress as { token?: unknown }).token)}.`,
    );
  }
  if (typeof progress.snapshot !== 'string' || !/^[0-9a-f]{64}$/.test(progress.snapshot)) {
    throw new InvalidProgressError('renegotiation progress.snapshot must be a 64-char hex digest.');
  }
  if (!Number.isInteger(progress.explored) || progress.explored < 0) {
    throw new InvalidProgressError('renegotiation progress.explored must be a non-negative integer.');
  }
  if (progress.phase !== 'optimize' && progress.phase !== 'core') {
    throw new InvalidProgressError(`Unknown renegotiation phase ${JSON.stringify(progress.phase)}.`);
  }
  if (progress.phase === 'optimize' && progress.optimize === null) {
    throw new InvalidProgressError('Optimize-phase renegotiation progress is missing its optimize state.');
  }
  if (progress.phase === 'core' && progress.mus === null) {
    throw new InvalidProgressError('Core-phase renegotiation progress is missing its MUS state.');
  }
  if (progress.optimize !== null) {
    for (const frame of progress.optimize.stack) {
      if (typeof frame.mask !== 'string' || !/^[0-9a-f]+$/.test(frame.mask)) {
        throw new InvalidProgressError('renegotiation optimize frame: mask must be a lowercase hex string.');
      }
    }
  }
}
