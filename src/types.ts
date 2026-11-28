/**
 * Public types for the dead-letter transfer state module.
 *
 * A "branch" is one routed copy of a message. Each branch records:
 *  - `path`: the real queue path since the last explicit rejection. It is the
 *    sole basis for automatic-expiry cycle decisions and is never replaced by
 *    the compressed summary.
 *  - `summary`: counts accumulated by queue and reason, most recent first.
 *  - `ttlMs`: the expiry policy of the queue the branch currently sits in.
 */

export const STATE_VERSION = 1 as const;

export type DeadLetterReasonKind = 'explicit-rejection' | 'expired';

export interface ExplicitRejectionReasonInput {
  kind: 'explicit-rejection';
  detail?: string;
}

export interface ExpiredReasonInput {
  kind: 'expired';
  /**
   * The TTL value in force when expiration happened. When omitted, the
   * branch's active TTL is used. That original value is retained in the
   * reason record even though it is removed from the source branch.
   */
  originalTtlMs?: number | null;
  detail?: string;
}

export type DeadLetterReasonInput = ExplicitRejectionReasonInput | ExpiredReasonInput;

/** The reason as recorded in the catalog. */
export interface ReasonRecord {
  kind: DeadLetterReasonKind;
  detail?: string;
  at: string;
  /** For expiration records: the TTL value that was removed/observed. For rejection: null. */
  originalTtlMs: number | null;
  /** True when this expiration removed an active TTL from the source branch. */
  ttlRemoved: boolean;
}

/** One compressed history entry. Counts are keyed by queue + reason kind. */
export interface HistorySummaryEntry {
  queue: string;
  reasonKind: DeadLetterReasonKind;
  count: number;
  lastAt: string;
}

export interface TransferTarget {
  queue: string;
  /** Expiry policy owned by the target queue. It is never inherited from the source. */
  expirationTtlMs?: number | null;
}

export type TransferTargetInput = string | TransferTarget;

export interface NormalizedTarget {
  queue: string;
  expirationTtlMs: number | null;
}

export interface DeadLetterTransferRequest {
  /** Stable caller-provided operation id. Retrying with this id is idempotent. */
  operationId: string;
  /** The current message branch. Its queue must match the branch state's queue. */
  branchId: string;
  /** The queue the message is dead-lettered from. */
  queue: string;
  reason: DeadLetterReasonInput;
  /** Target queues resolved by the routing layer. Duplicates are derived only once. */
  targets: readonly TransferTargetInput[];
  /** Maximum serialized UTF-8 bytes for any one derived branch metadata payload. */
  byteBudget: number;
}

export type AllowedTransferRule =
  | 'explicit-rejection-opens-new-path'
  | 'automatic-expiry-target-not-on-current-path';

/** Why a candidate target branch is allowed to be re-delivered. Evidence, not a summary. */
export interface TransferDecisionEvidence {
  outcome: 'allowed';
  rule: AllowedTransferRule;
  sourceBranchId: string;
  sourceQueue: string;
  /** Real path since the last explicit rejection, including the source queue. */
  sourcePath: string[];
  /** Exact path inspected by the cycle rule. */
  checkedPath: string[];
  targetQueue: string;
  /** Real resulting path, never a compressed summary. */
  resultingPath: string[];
  /** True when the target queue already appears on the source path. */
  targetOnPath: boolean;
  /** True only for explicit rejection into a queue already on the path (allowed re-entry). */
  reentryIntoVisitedQueue: boolean;
  at: string;
}

export type CycleRule = 'automatic-expiry-target-on-current-path';

/** Why a candidate target branch was discarded as a cycle. */
export interface CycleEvidence {
  outcome: 'cycle-discarded';
  rule: CycleRule;
  /** Deterministic cycle evidence id. */
  candidateId: string;
  /** The derivation id the discarded candidate would have used. No branch exists for it. */
  derivationId: string;
  sourceBranchId: string;
  sourceQueue: string;
  /** Real path since the last explicit rejection, including the source queue. */
  sourcePath: string[];
  /** Exact path inspected by the cycle rule. */
  checkedPath: string[];
  targetQueue: string;
  /** Real path including the repeated target, e.g. [A, B, C] + C -> [A, B, C, C]. */
  realPath: string[];
  /** Index in realPath where the repeated target first appears. */
  repeatedAt: number;
  repeatedQueue: string;
  /** Explanatory only. Never used to decide that this is a cycle. */
  summarySnapshot: HistorySummaryEntry[];
  at: string;
}

export interface DerivedBranchMetadata {
  version: typeof STATE_VERSION;
  derivationId: string;
  branchId: string;
  operationId: string;
  sourceBranchId: string;
  sourceQueue: string;
  targetQueue: string;
  reason: ReasonRecord;
  /** Real path since the last explicit rejection, with the target appended (or reset for rejection). */
  path: string[];
  /** Compressed history. Explanatory only; cycle decisions use `path`. */
  summary: HistorySummaryEntry[];
  ttlMs: number | null;
  decision: TransferDecisionEvidence;
  createdAt: string;
}

export type BranchStatus = 'active' | 'draining' | 'removed';

export interface BranchRecord {
  version: typeof STATE_VERSION;
  branchId: string;
  queue: string;
  /** Real path since the last explicit rejection, including the current queue. */
  path: string[];
  /** Compressed history counts, most recent first. */
  summary: HistorySummaryEntry[];
  /** Active TTL for this branch, or null when its queue's policy has no TTL / it was removed. */
  ttlMs: number | null;
  status: BranchStatus;
  createdAt: string;
  updatedAt: string;
  parentBranchId: string | null;
  originOperationId: string | null;
  derivationId: string | null;
  /** How this branch was allowed to exist, when it came from a transfer. */
  lastDecision: TransferDecisionEvidence | null;
  /** Cycles observed while dead-lettering from this branch. Retained even after removal. */
  cycleEvidence: CycleEvidence[];
  reasonLog: ReasonRecord[];
  pendingOperationId: string | null;
  removedAt: string | null;
  removalReason: string | null;
}

export type ConfirmationStatus = 'pending' | 'confirmed';

export interface ConfirmationRecord {
  status: ConfirmationStatus;
  receipt: string | null;
  acceptedAt: string | null;
  attempts: number;
  lastError: string | null;
}

export interface DerivedBranchPlan {
  derivationId: string;
  branchId: string;
  targetQueue: string;
  expirationTtlMs: number | null;
  metadata: DerivedBranchMetadata;
  metadataBytes: number;
  /** Full record so a crash between plan journaling and catalog application can be healed. */
  branch: BranchRecord;
}

export type TransferPlanStatus = 'persisted' | 'completed';

export interface TransferPlanErrorRecord {
  derivationId: string;
  message: string;
  at: string;
}

export interface TransferPlan {
  version: typeof STATE_VERSION;
  operationId: string;
  /** Monotonic order of this plan relative to every other journaled plan. */
  sequence: number;
  requestFingerprint: string;
  sourceBranchId: string;
  sourceQueue: string;
  reason: ReasonRecord;
  summaryBefore: HistorySummaryEntry[];
  summaryAfter: HistorySummaryEntry[];
  sourcePathBefore: string[];
  ttlBefore: number | null;
  ttlAfter: number | null;
  targets: NormalizedTarget[];
  derived: DerivedBranchPlan[];
  cycles: CycleEvidence[];
  byteBudget: number;
  status: TransferPlanStatus;
  confirmations: Record<string, ConfirmationRecord>;
  /** Exact source snapshot after this plan was applied (draining, TTL removed). */
  sourceAfter: BranchRecord;
  /** Exact removed source snapshot, written once every non-cycle target is confirmed. */
  sourceFinal: BranchRecord | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  errors: TransferPlanErrorRecord[];
}

export interface RegisterBranchInput {
  branchId: string;
  queue: string;
  ttlMs?: number | null;
}

export interface TargetAcceptInput {
  derivationId: string;
  operationId: string;
  branchId: string;
  sourceBranchId: string;
  sourceQueue: string;
  targetQueue: string;
  metadata: DerivedBranchMetadata;
}

export interface TargetAcceptResult {
  accepted: boolean;
  receipt?: string;
}

/**
 * The target adapter must treat `derivationId` as its idempotency key. A
 * repeated accept for the same derivationId returns the original receipt and
 * must not create a second delivery.
 */
export interface TargetAdapter {
  accept(input: TargetAcceptInput): Promise<TargetAcceptResult>;
}

export interface CatalogDecision {
  id: string;
  kind: 'derived-branch' | 'cycle-candidate';
  operationId: string;
  sourceBranchId: string;
  sourceQueue: string;
  targetQueue: string;
  outcome: 'allowed-redelivery' | 'cycle-discarded';
  rule: string;
  /** Real path used as the decision basis. */
  realPath: string[];
  /** Exact path inspected by the cycle rule. */
  checkedPath: string[];
  summary: HistorySummaryEntry[];
  /** For allowed decisions: derived branchId. For cycle candidates: null. */
  branchId: string | null;
  /** For allowed decisions: derivationId. For cycle candidates: null. */
  derivationId: string | null;
  /** Deterministic id of the discarded candidate when this decision is a cycle. */
  candidateId: string | null;
  decisionBasis: 'real-path';
  explanation: string;
}

export interface BranchExplanation {
  branchId: string;
  queue: string;
  status: BranchStatus;
  realPath: string[];
  summary: HistorySummaryEntry[];
  ttlMs: number | null;
  reasonLog: ReasonRecord[];
  parentBranchId: string | null;
  originOperationId: string | null;
  derivationId: string | null;
  lastDecision: TransferDecisionEvidence | null;
  cyclesObserved: CycleEvidence[];
  pendingOperationId: string | null;
  removedAt: string | null;
  removalReason: string | null;
  explanation: string;
}

export interface CatalogOperationSummary {
  operationId: string;
  sourceBranchId: string;
  sourceQueue: string;
  reasonKind: DeadLetterReasonKind;
  status: TransferPlanStatus;
  createdAt: string;
  targets: string[];
  derived: Array<{
    derivationId: string;
    branchId: string;
    targetQueue: string;
    confirmation: ConfirmationStatus;
  }>;
  cycles: Array<{
    targetQueue: string;
    checkedPath: string[];
    realPath: string[];
  }>;
}

export interface StateCatalog {
  generatedAt: string;
  branches: BranchExplanation[];
  decisions: CatalogDecision[];
  operations: CatalogOperationSummary[];
}

export interface TransferResult {
  operationId: string;
  replayed: boolean;
  plan: TransferPlan;
  sourceBranch: BranchExplanation;
  derivedBranches: BranchExplanation[];
  cycles: CycleEvidence[];
  pendingDerivationIds: string[];
}

export interface RecoveryResult {
  replayedPlans: string[];
  resumedOperations: string[];
  pending: Array<{ operationId: string; derivationIds: string[] }>;
}

export interface ServiceFailpoints {
  /** Throw after the plan journal is written but before it is applied to the catalog. */
  crashAfterJournalWrite?: boolean;
  /** Throw after this many successful target accepts, before their receipts are durably recorded. */
  crashAfterAccepts?: number;
  /** Throw after this many confirmations have been durably recorded. */
  crashAfterConfirmations?: number;
}

export interface ServiceOptions {
  directory: string;
  adapter: TargetAdapter;
  clock?: () => string;
  failpoints?: ServiceFailpoints;
}
