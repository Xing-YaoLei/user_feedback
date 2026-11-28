import type {
  BranchExplanation,
  BranchRecord,
  CatalogDecision,
  CycleEvidence,
  DerivedBranchMetadata,
  DerivedBranchPlan,
  HistorySummaryEntry,
  NormalizedTarget,
  ReasonRecord,
  TransferDecisionEvidence,
  TransferPlan,
} from './types.ts';
import { STATE_VERSION } from './types.ts';
import type { NormalizedOperation } from './normalize.ts';
import { DeadLetterError, bumpSummary, cloneSummary, sha256, utf8Bytes } from './normalize.ts';

export interface PlannerContext {
  branches: Readonly<Record<string, BranchRecord>>;
  op: NormalizedOperation;
  clock: () => string;
  /** Monotonic order relative to every other journaled plan. Assigned by the service. */
  sequence: number;
}

export interface PlannerOutput {
  plan: TransferPlan;
}

export function derivationIdFor(operationId: string, sourceBranchId: string, targetQueue: string): string {
  return `d-${sha256(`derivation\u0000${operationId}\u0000${sourceBranchId}\u0000${targetQueue}`).slice(0, 32)}`;
}

export function branchIdFor(operationId: string, sourceBranchId: string, targetQueue: string): string {
  return `b-${sha256(`branch\u0000${operationId}\u0000${sourceBranchId}\u0000${targetQueue}`).slice(0, 32)}`;
}

/** Ensure the path includes the branch's current queue as its last element. */
function realPathOf(branch: BranchRecord): string[] {
  const path = [...branch.path];
  if (path[path.length - 1] !== branch.queue) path.push(branch.queue);
  return path;
}

function describeCycle(checkedPath: string[], targetQueue: string, repeatedAt: number): string {
  const segment = checkedPath.slice(repeatedAt);
  return `${targetQueue} already appears on the real queue path since the last explicit rejection: ${segment.join(
    ' -> ',
  )} -> ${targetQueue}. Automatic expiry discards only this target branch; it returns this cycle evidence instead of deriving it.`;
}

function describeAllowed(evidence: TransferDecisionEvidence): string {
  if (evidence.rule === 'explicit-rejection-opens-new-path') {
    return evidence.reentryIntoVisitedQueue
      ? `Explicit rejection at ${evidence.sourceQueue} opens a new path, so ${evidence.targetQueue} may be re-entered even though it was visited earlier (previous path [${evidence.sourcePath.join(', ')}]).`
      : `Explicit rejection at ${evidence.sourceQueue} opens a new path, so ${evidence.targetQueue} is allowed.`;
  }
  return `Automatic expiry at ${evidence.sourceQueue} may move to ${evidence.targetQueue} because ${evidence.targetQueue} is not on the real queue path [${evidence.checkedPath.join(', ')}].`;
}

/**
 * Build the whole derivation plan without mutating any persisted state. The
 * source branch is only consumed if every derived metadata record fits the
 * caller's byte budget.
 */
export function planTransfer(ctx: PlannerContext): PlannerOutput {
  const { branches, op, clock, sequence } = ctx;
  const source = branches[op.branchId];
  if (!source) {
    throw new DeadLetterError('unknown-branch', `branch ${op.branchId} is not in the catalog`, 404);
  }
  if (source.status === 'removed') {
    throw new DeadLetterError(
      'branch-removed',
      `branch ${op.branchId} was already removed: ${source.removalReason ?? 'unknown reason'}`,
      409,
    );
  }
  if (source.status === 'draining') {
    throw new DeadLetterError(
      'branch-draining',
      `branch ${op.branchId} is still draining under operation ${source.pendingOperationId}`,
      409,
    );
  }
  if (source.queue !== op.queue) {
    throw new DeadLetterError(
      'queue-mismatch',
      `branch ${op.branchId} is at queue ${source.queue}, not ${op.queue}`,
      409,
    );
  }

  const at = clock();
  const isExpiry = op.reasonKind === 'expired';
  const ttlRemoved = isExpiry && source.ttlMs !== null;
  // An expiry records the TTL that was removed. The branch's active TTL is
  // authoritative; a caller-supplied value is used only when the state module
  // has no TTL for the branch. The value is captured before it is cleared.
  const originalTtl = isExpiry ? (source.ttlMs ?? op.originalTtlMs) : null;

  const reason: ReasonRecord = {
    kind: op.reasonKind,
    at,
    originalTtlMs: originalTtl,
    ttlRemoved,
  };
  if (op.reasonDetail !== undefined) reason.detail = op.reasonDetail;

  const sourcePath = realPathOf(source);
  const summaryBefore = cloneSummary(source.summary);
  // Compressed history: counts by queue+reason, most recent entry first.
  const summaryAfter = bumpSummary(summaryBefore, source.queue, op.reasonKind, at);

  // Expiry removes the TTL used for automatic expiry; the value survives only in
  // the reason record. Targets then follow their own expiration policy.
  const sourceTtlAfter = isExpiry ? null : source.ttlMs;

  const derived: DerivedBranchPlan[] = [];
  const cycles: CycleEvidence[] = [];
  const budgetFailures: string[] = [];
  const derivedBranchIds = new Set<string>();

  for (const target of op.targets) {
    const candidate = deriveOne({ op, source, sourcePath, summaryAfter, reason, target, at });
    if (candidate.kind === 'cycle') {
      cycles.push(candidate.evidence);
      continue;
    }
    if (derivedBranchIds.has(candidate.metadata.branchId)) continue;
    const metadataBytes = utf8Bytes(JSON.stringify(candidate.metadata));
    if (metadataBytes > op.byteBudget) {
      budgetFailures.push(
        `derived metadata for ${target.queue} is ${metadataBytes} bytes, over byteBudget ${op.byteBudget}`,
      );
      continue;
    }
    derivedBranchIds.add(candidate.metadata.branchId);
    derived.push({
      derivationId: candidate.metadata.derivationId,
      branchId: candidate.metadata.branchId,
      targetQueue: target.queue,
      expirationTtlMs: target.expirationTtlMs,
      metadata: candidate.metadata,
      metadataBytes,
      branch: candidate.branch,
    });
  }

  if (budgetFailures.length > 0) {
    // The whole operation is rejected; nothing has been written, so the source
    // branch remains byte-for-byte unchanged.
    throw new DeadLetterError(
      'byte-budget-exceeded',
      `no branch was derived and the source is unchanged: ${budgetFailures.join('; ')}`,
      413,
    );
  }

  // With no derived target (every target cycled) the message was not
  // re-delivered anywhere, so the source stays active instead of being removed.
  const sourceWillDrain = derived.length > 0;
  const sourceAfter: BranchRecord = {
    ...source,
    summary: cloneSummary(summaryAfter),
    ttlMs: sourceTtlAfter,
    status: sourceWillDrain ? 'draining' : 'active',
    updatedAt: at,
    pendingOperationId: sourceWillDrain ? op.operationId : null,
    reasonLog: [...source.reasonLog, reason],
    cycleEvidence: [...source.cycleEvidence, ...cycles],
  };

  const plan: TransferPlan = {
    version: STATE_VERSION,
    operationId: op.operationId,
    sequence,
    requestFingerprint: op.fingerprint,
    sourceBranchId: source.branchId,
    sourceQueue: source.queue,
    reason,
    summaryBefore,
    summaryAfter,
    sourcePathBefore: sourcePath,
    ttlBefore: source.ttlMs,
    ttlAfter: sourceTtlAfter,
    targets: op.targets,
    derived,
    cycles,
    byteBudget: op.byteBudget,
    status: sourceWillDrain ? 'persisted' : 'completed',
    confirmations: {},
    sourceAfter,
    sourceFinal: null,
    createdAt: at,
    updatedAt: at,
    completedAt: sourceWillDrain ? null : at,
    errors: [],
  };
  return { plan };
}

interface DeriveOneInput {
  op: NormalizedOperation;
  source: BranchRecord;
  sourcePath: string[];
  summaryAfter: HistorySummaryEntry[];
  reason: ReasonRecord;
  target: NormalizedTarget;
  at: string;
}

type DeriveOneResult =
  | { kind: 'derived'; metadata: DerivedBranchMetadata; branch: BranchRecord }
  | { kind: 'cycle'; evidence: CycleEvidence };

function deriveOne(input: DeriveOneInput): DeriveOneResult {
  const { op, source, sourcePath, summaryAfter, reason, target, at } = input;
  const isRejection = op.reasonKind === 'explicit-rejection';
  // The real path since the last explicit rejection is the only cycle basis.
  // Branches with equal summaries on other paths therefore cannot leak a cycle
  // conclusion into this one.
  const checkedPath = [...sourcePath];

  const derivationId = derivationIdFor(op.operationId, source.branchId, target.queue);
  const branchId = branchIdFor(op.operationId, source.branchId, target.queue);

  if (!isRejection) {
    const repeatedAt = checkedPath.indexOf(target.queue);
    if (repeatedAt !== -1) {
      const evidence: CycleEvidence = {
        outcome: 'cycle-discarded',
        rule: 'automatic-expiry-target-on-current-path',
        candidateId: `c-${derivationId.slice(2)}`,
        derivationId,
        sourceBranchId: source.branchId,
        sourceQueue: source.queue,
        sourcePath: [...sourcePath],
        checkedPath: [...checkedPath],
        targetQueue: target.queue,
        realPath: [...checkedPath, target.queue],
        repeatedAt,
        repeatedQueue: target.queue,
        summarySnapshot: cloneSummary(summaryAfter),
        at,
      };
      return { kind: 'cycle', evidence };
    }
  }

  // Explicit rejection opens a new path starting at the source queue and may
  // re-enter any queue visited before the rejection. Automatic expiry continues
  // the path only when the target is absent from it.
  const resultingPath = isRejection ? [source.queue, target.queue] : [...checkedPath, target.queue];
  const rule = isRejection
    ? 'explicit-rejection-opens-new-path'
    : 'automatic-expiry-target-not-on-current-path';

  const decision: TransferDecisionEvidence = {
    outcome: 'allowed',
    rule,
    sourceBranchId: source.branchId,
    sourceQueue: source.queue,
    sourcePath: [...sourcePath],
    checkedPath: [...checkedPath],
    targetQueue: target.queue,
    resultingPath: [...resultingPath],
    targetOnPath: checkedPath.includes(target.queue),
    reentryIntoVisitedQueue: isRejection && sourcePath.slice(0, -1).includes(target.queue),
    at,
  };

  const metadata: DerivedBranchMetadata = {
    version: STATE_VERSION,
    derivationId,
    branchId,
    operationId: op.operationId,
    sourceBranchId: source.branchId,
    sourceQueue: source.queue,
    targetQueue: target.queue,
    reason: { ...reason },
    path: [...resultingPath],
    summary: cloneSummary(summaryAfter),
    ttlMs: target.expirationTtlMs,
    decision,
    createdAt: at,
  };

  const branch: BranchRecord = {
    version: STATE_VERSION,
    branchId,
    queue: target.queue,
    path: [...resultingPath],
    summary: cloneSummary(summaryAfter),
    ttlMs: target.expirationTtlMs,
    status: 'active',
    createdAt: at,
    updatedAt: at,
    parentBranchId: source.branchId,
    originOperationId: op.operationId,
    derivationId,
    lastDecision: decision,
    cycleEvidence: [],
    reasonLog: [],
    pendingOperationId: null,
    removedAt: null,
    removalReason: null,
  };

  return { kind: 'derived', metadata, branch };
}

export function decisionFromDerivation(plan: TransferPlan, item: DerivedBranchPlan): CatalogDecision {
  return {
    id: `dec-${item.derivationId.slice(2, 20)}`,
    kind: 'derived-branch',
    operationId: plan.operationId,
    sourceBranchId: plan.sourceBranchId,
    sourceQueue: plan.sourceQueue,
    targetQueue: item.targetQueue,
    outcome: 'allowed-redelivery',
    rule: item.metadata.decision.rule,
    realPath: [...item.metadata.path],
    checkedPath: [...item.metadata.decision.checkedPath],
    summary: cloneSummary(item.metadata.summary),
    branchId: item.branchId,
    derivationId: item.derivationId,
    candidateId: null,
    decisionBasis: 'real-path',
    explanation: describeAllowed(item.metadata.decision),
  };
}

export function decisionFromCycle(plan: TransferPlan, evidence: CycleEvidence): CatalogDecision {
  return {
    id: `dec-${evidence.candidateId.slice(2, 20)}`,
    kind: 'cycle-candidate',
    operationId: plan.operationId,
    sourceBranchId: evidence.sourceBranchId,
    sourceQueue: evidence.sourceQueue,
    targetQueue: evidence.targetQueue,
    outcome: 'cycle-discarded',
    rule: evidence.rule,
    realPath: [...evidence.realPath],
    checkedPath: [...evidence.checkedPath],
    summary: cloneSummary(evidence.summarySnapshot),
    branchId: null,
    derivationId: null,
    candidateId: evidence.candidateId,
    decisionBasis: 'real-path',
    explanation: describeCycle(evidence.checkedPath, evidence.targetQueue, evidence.repeatedAt),
  };
}

export function explainBranch(branch: BranchRecord): BranchExplanation {
  let explanation: string;
  if (branch.removedAt) {
    explanation = `Branch ${branch.branchId} was removed from ${branch.queue} only after every non-cycle target was confirmed (${branch.removalReason ?? 'completed'}). Its real path and decisions are retained for explanation.`;
  } else if (branch.status === 'draining') {
    explanation = `Branch ${branch.branchId} is draining at ${branch.queue}; operation ${branch.pendingOperationId} is still awaiting confirmation of its non-cycle targets.`;
  } else if (branch.lastDecision) {
    explanation = describeAllowed(branch.lastDecision);
  } else {
    explanation = `Branch ${branch.branchId} was registered directly at ${branch.queue}.`;
  }
  return {
    branchId: branch.branchId,
    queue: branch.queue,
    status: branch.status,
    realPath: [...branch.path],
    summary: cloneSummary(branch.summary),
    ttlMs: branch.ttlMs,
    reasonLog: branch.reasonLog.map((r) => ({ ...r })),
    parentBranchId: branch.parentBranchId,
    originOperationId: branch.originOperationId,
    derivationId: branch.derivationId,
    lastDecision: branch.lastDecision ? cloneDecision(branch.lastDecision) : null,
    cyclesObserved: branch.cycleEvidence.map(cloneCycle),
    pendingOperationId: branch.pendingOperationId,
    removedAt: branch.removedAt,
    removalReason: branch.removalReason,
    explanation,
  };
}

export function cloneCycle(evidence: CycleEvidence): CycleEvidence {
  return {
    ...evidence,
    sourcePath: [...evidence.sourcePath],
    checkedPath: [...evidence.checkedPath],
    realPath: [...evidence.realPath],
    summarySnapshot: cloneSummary(evidence.summarySnapshot),
  };
}

export function cloneDecision(evidence: TransferDecisionEvidence): TransferDecisionEvidence {
  return {
    ...evidence,
    sourcePath: [...evidence.sourcePath],
    checkedPath: [...evidence.checkedPath],
    resultingPath: [...evidence.resultingPath],
  };
}

export function cloneBranch(branch: BranchRecord): BranchRecord {
  return {
    ...branch,
    path: [...branch.path],
    summary: cloneSummary(branch.summary),
    reasonLog: branch.reasonLog.map((r) => ({ ...r })),
    cycleEvidence: branch.cycleEvidence.map(cloneCycle),
    lastDecision: branch.lastDecision ? cloneDecision(branch.lastDecision) : null,
  };
}
