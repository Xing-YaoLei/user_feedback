import type {
  BranchExplanation,
  BranchRecord,
  CatalogOperationSummary,
  DeadLetterTransferRequest,
  DerivedBranchPlan,
  RecoveryResult,
  RegisterBranchInput,
  ServiceFailpoints,
  ServiceOptions,
  StateCatalog,
  TargetAcceptInput,
  TargetAdapter,
  TransferPlan,
  TransferResult,
} from './types.ts';
import { STATE_VERSION } from './types.ts';
import { DeadLetterError, cloneSummary, normalizeRequest } from './normalize.ts';
import {
  cloneBranch,
  cloneCycle,
  decisionFromCycle,
  decisionFromDerivation,
  explainBranch,
  planTransfer,
} from './planner.ts';
import { StateStore, type StoredCatalog, type StoredOperation } from './storage.ts';

export class SimulatedCrashError extends Error {
  constructor(stage: string) {
    super(`simulated crash at stage: ${stage}`);
    this.name = 'SimulatedCrashError';
  }
}

/** Serializes catalog mutations so interleaved calls observe consistent state. */
class AsyncLock {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}

function buildStoredOperation(plan: TransferPlan): StoredOperation {
  return {
    operationId: plan.operationId,
    requestFingerprint: plan.requestFingerprint,
    sourceBranchId: plan.sourceBranchId,
    sourceQueue: plan.sourceQueue,
    reasonKind: plan.reason.kind,
    targets: plan.targets.map((t) => t.queue),
    derived: plan.derived.map((item) => ({
      derivationId: item.derivationId,
      branchId: item.branchId,
      targetQueue: item.targetQueue,
      confirmation: plan.confirmations[item.derivationId]?.status ?? 'pending',
    })),
    cycles: plan.cycles.map((c) => ({
      targetQueue: c.targetQueue,
      checkedPath: [...c.checkedPath],
      realPath: [...c.realPath],
    })),
    status: plan.status,
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
    completedAt: plan.completedAt,
  };
}

/**
 * Apply a plan to a catalog snapshot. This is a pure function of the plan's
 * durable state, so replaying it after a crash at any point converges on the
 * same catalog. Sequence guards keep replay from overwriting newer state.
 */
export function applyPlanToCatalog(catalog: StoredCatalog, plan: TransferPlan): boolean {
  const before = JSON.stringify(catalog);

  const sourceSnapshot =
    plan.status === 'completed' && plan.sourceFinal ? plan.sourceFinal : plan.sourceAfter;
  const sourceSequence = catalog.branchSequences[plan.sourceBranchId];
  if (sourceSequence === undefined || plan.sequence >= sourceSequence) {
    catalog.branches[plan.sourceBranchId] = cloneBranch(sourceSnapshot);
    catalog.branchSequences[plan.sourceBranchId] = plan.sequence;
  }

  // A derived branch exists in the catalog only after its target confirmed the
  // derivation. Unconfirmed derivations stay exclusively in the journal.
  for (const item of plan.derived) {
    if (plan.confirmations[item.derivationId]?.status !== 'confirmed') continue;
    if (catalog.branches[item.branchId]) continue;
    catalog.branches[item.branchId] = cloneBranch(item.branch);
    catalog.branchSequences[item.branchId] = plan.sequence;
  }

  const decisionIds = new Set(catalog.decisions.map((d) => d.id));
  for (const item of plan.derived) {
    // An allowed-redelivery decision is recorded only once the derivation was
    // confirmed, so every decision that names a branch points at a real branch.
    if (plan.confirmations[item.derivationId]?.status !== 'confirmed') continue;
    const decision = decisionFromDerivation(plan, item);
    if (!decisionIds.has(decision.id)) {
      catalog.decisions.push(decision);
      decisionIds.add(decision.id);
    }
  }
  for (const cycle of plan.cycles) {
    const decision = decisionFromCycle(plan, cycle);
    if (!decisionIds.has(decision.id)) {
      catalog.decisions.push(decision);
      decisionIds.add(decision.id);
    }
  }

  catalog.operations[plan.operationId] = buildStoredOperation(plan);
  return JSON.stringify(catalog) !== before;
}

function sourceFinalFrom(plan: TransferPlan, at: string): BranchRecord {
  return {
    ...plan.sourceAfter,
    status: 'removed',
    pendingOperationId: null,
    removedAt: at,
    updatedAt: at,
    removalReason: `operation ${plan.operationId} completed after ${plan.derived.length} non-cycle target(s) confirmed; ${plan.cycles.length} cycle candidate(s) discarded`,
  };
}

export class DeadLetterTransferService {
  readonly directory: string;
  private readonly store: StateStore;
  private readonly adapter: TargetAdapter;
  private readonly clock: () => string;
  private readonly failpoints: ServiceFailpoints;
  private readonly lock = new AsyncLock();
  private acceptCount = 0;
  private confirmationWriteCount = 0;

  constructor(options: ServiceOptions) {
    this.directory = options.directory;
    this.store = new StateStore(options.directory);
    this.adapter = options.adapter;
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.failpoints = { ...(options.failpoints ?? {}) };
  }

  async init(): Promise<void> {
    await this.store.init();
  }

  private now(): string {
    return this.clock();
  }

  async registerBranch(input: RegisterBranchInput): Promise<BranchExplanation> {
    if (typeof input.branchId !== 'string' || input.branchId.trim() === '') {
      throw new DeadLetterError('invalid-request', 'branchId must be a non-empty string');
    }
    if (typeof input.queue !== 'string' || input.queue.trim() === '') {
      throw new DeadLetterError('invalid-request', 'queue must be a non-empty string');
    }
    const ttlMs = input.ttlMs === undefined || input.ttlMs === null ? null : input.ttlMs;
    if (ttlMs !== null && (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0)) {
      throw new DeadLetterError('invalid-request', 'ttlMs must be a positive number when provided');
    }

    return this.lock.run(async () => {
      await this.store.init();
      const catalog = await this.store.readCatalog();
      const existing = catalog.branches[input.branchId];
      if (existing) {
        if (existing.status === 'active' && existing.queue === input.queue && existing.ttlMs === ttlMs) {
          return explainBranch(existing);
        }
        // Never overwrite historical evidence. A removed or draining branch keeps
        // its path and decision record so a restart can still explain it.
        throw new DeadLetterError(
          'branch-conflict',
          `branch ${input.branchId} already exists with status ${existing.status} at ${existing.queue}`,
          409,
        );
      }
      const at = this.now();
      const branch: BranchRecord = {
        version: STATE_VERSION,
        branchId: input.branchId,
        queue: input.queue,
        path: [input.queue],
        summary: [],
        ttlMs,
        status: 'active',
        createdAt: at,
        updatedAt: at,
        parentBranchId: null,
        originOperationId: null,
        derivationId: null,
        lastDecision: null,
        cycleEvidence: [],
        reasonLog: [],
        pendingOperationId: null,
        removedAt: null,
        removalReason: null,
      };
      catalog.branches[branch.branchId] = branch;
      catalog.branchSequences[branch.branchId] = 0;
      await this.store.writeCatalog(catalog);
      return explainBranch(branch);
    });
  }

  /**
   * Persist the whole derivation plan, then apply it, then let the target
   * adapter accept each derivation keyed by derivationId. Retrying the same
   * operationId replays the original plan; different content is a conflict.
   */
  async transfer(request: DeadLetterTransferRequest): Promise<TransferResult> {
    const op = normalizeRequest(request);
    return this.lock.run(async () => {
      await this.store.init();
      const existing = await this.store.readPlan(op.operationId);
      if (existing) {
        if (existing.requestFingerprint !== op.fingerprint) {
          throw new DeadLetterError(
            'operation-conflict',
            `operationId ${op.operationId} was already used with different content`,
            409,
          );
        }
        const catalog = await this.store.readCatalog();
        await this.drivePlan(catalog, existing);
        return this.resultFromPlan(existing, catalog, true);
      }

      const catalog = await this.store.readCatalog();
      const plans = await this.store.listPlans();
      const sequence = plans.reduce((max, p) => Math.max(max, p.sequence ?? 0), 0) + 1;
      // Planning is pure: a byte-budget failure throws before any write, leaving
      // the source branch byte-for-byte unchanged.
      const { plan } = planTransfer({ branches: catalog.branches, op, clock: this.clock, sequence });

      // 1. The full derived plan is durable before the target adapter sees it.
      await this.store.writePlan(plan);
      if (this.failpoints.crashAfterJournalWrite) {
        throw new SimulatedCrashError('after-journal-write');
      }

      // 2. Reflect the consumed source (draining, TTL removed) immediately.
      applyPlanToCatalog(catalog, plan);
      await this.store.writeCatalog(catalog);

      // 3. Confirm each non-cycle derivation, then remove the source only once
      //    every one of them is confirmed.
      await this.drivePlan(catalog, plan);
      return this.resultFromPlan(plan, catalog, false);
    });
  }

  /** Retry an existing operation, re-sending only the unconfirmed derivations. */
  async resume(operationId: string): Promise<TransferResult> {
    return this.lock.run(async () => {
      await this.store.init();
      const plan = await this.store.readPlan(operationId);
      if (!plan) {
        throw new DeadLetterError('unknown-operation', `operation ${operationId} has no journal`, 404);
      }
      const catalog = await this.store.readCatalog();
      await this.drivePlan(catalog, plan);
      return this.resultFromPlan(plan, catalog, true);
    });
  }

  /**
   * Restart entry point: replay every journaled plan in sequence order, then
   * re-send only the confirmations that never became durable.
   */
  async recover(): Promise<RecoveryResult> {
    return this.lock.run(async () => {
      await this.store.init();
      const catalog = await this.store.readCatalog();
      const plans = await this.store.listPlans();
      plans.sort((a, b) => a.sequence - b.sequence || a.operationId.localeCompare(b.operationId));
      const replayedPlans: string[] = [];
      const resumedOperations: string[] = [];
      let changed = false;

      for (const plan of plans) {
        if (applyPlanToCatalog(catalog, plan)) changed = true;
        replayedPlans.push(plan.operationId);
        const unconfirmed = plan.derived.filter(
          (d) => plan.confirmations[d.derivationId]?.status !== 'confirmed',
        );
        if (plan.status === 'completed') continue;
        // Resume when confirmations are missing, or when every derivation is
        // confirmed but the source removal never became durable (crash between
        // the final confirmation and the completion write).
        const needsCompletion = unconfirmed.length === 0 && plan.derived.length > 0;
        if (unconfirmed.length > 0 || needsCompletion) {
          resumedOperations.push(plan.operationId);
          await this.drivePlan(catalog, plan);
          changed = true;
        }
      }
      if (changed) await this.store.writeCatalog(catalog);

      const pending: RecoveryResult['pending'] = [];
      for (const plan of plans) {
        const unconfirmed = plan.derived
          .filter((d) => plan.confirmations[d.derivationId]?.status !== 'confirmed')
          .map((d) => d.derivationId);
        if (unconfirmed.length > 0) pending.push({ operationId: plan.operationId, derivationIds: unconfirmed });
      }
      return { replayedPlans, resumedOperations, pending };
    });
  }

  /** Full state catalog with per-branch and per-decision evidence. */
  async getCatalog(): Promise<StateCatalog> {
    await this.store.init();
    const catalog = await this.store.readCatalog();
    return {
      generatedAt: this.now(),
      branches: Object.values(catalog.branches)
        .map(explainBranch)
        .sort((a, b) => a.branchId.localeCompare(b.branchId)),
      decisions: catalog.decisions
        .map((d) => ({
          ...d,
          realPath: [...d.realPath],
          checkedPath: [...d.checkedPath],
          summary: cloneSummary(d.summary),
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
      operations: Object.values(catalog.operations)
        .map(toOperationSummary)
        .sort((a, b) => a.operationId.localeCompare(b.operationId)),
    };
  }

  async getBranch(branchId: string): Promise<BranchExplanation | null> {
    const catalog = await this.store.readCatalog();
    const branch = catalog.branches[branchId];
    return branch ? explainBranch(branch) : null;
  }

  async listJournal(): Promise<TransferPlan[]> {
    return this.store.listPlans();
  }

  private async drivePlan(catalog: StoredCatalog, plan: TransferPlan): Promise<void> {
    // Reflect the current durable plan state before touching targets (idempotent).
    applyPlanToCatalog(catalog, plan);
    await this.store.writeCatalog(catalog);

    if (plan.status === 'completed') return;

    for (const item of plan.derived) {
      if (plan.confirmations[item.derivationId]?.status === 'confirmed') continue;
      const prior = plan.confirmations[item.derivationId];
      const attempts = (prior?.attempts ?? 0) + 1;
      const input: TargetAcceptInput = {
        derivationId: item.derivationId,
        operationId: plan.operationId,
        branchId: item.branchId,
        sourceBranchId: plan.sourceBranchId,
        sourceQueue: plan.sourceQueue,
        targetQueue: item.targetQueue,
        metadata: item.metadata,
      };

      let accepted = false;
      let receipt: string | null = null;
      let lastError: string | null = null;
      try {
        const result = await this.adapter.accept(input);
        this.acceptCount += 1;
        if (result.accepted) {
          accepted = true;
          receipt = result.receipt ?? `${item.derivationId}:${item.branchId}`;
        } else {
          lastError = 'target adapter rejected the derivation';
        }
        if (this.failpoints.crashAfterAccepts !== undefined && this.acceptCount >= this.failpoints.crashAfterAccepts) {
          // The target has the delivery but the receipt never became durable.
          throw new SimulatedCrashError('after-accept-before-confirmation-write');
        }
      } catch (error) {
        if (error instanceof SimulatedCrashError) throw error;
        lastError = error instanceof Error ? error.message : String(error);
      }

      if (accepted) {
        plan.confirmations[item.derivationId] = {
          status: 'confirmed',
          receipt,
          acceptedAt: this.now(),
          attempts,
          lastError: null,
        };
      } else {
        plan.confirmations[item.derivationId] = {
          status: 'pending',
          receipt: null,
          acceptedAt: null,
          attempts,
          lastError,
        };
        plan.errors.push({
          derivationId: item.derivationId,
          message: lastError ?? 'unknown error',
          at: this.now(),
        });
      }
      plan.updatedAt = this.now();
      // Durable per-derivation confirmation: a restart re-sends only what has no
      // durable receipt.
      await this.store.writePlan(plan);
      if (!accepted) continue;

      this.confirmationWriteCount += 1;
      applyPlanToCatalog(catalog, plan);
      await this.store.writeCatalog(catalog);
      if (
        this.failpoints.crashAfterConfirmations !== undefined &&
        this.confirmationWriteCount >= this.failpoints.crashAfterConfirmations
      ) {
        throw new SimulatedCrashError('after-confirmation-write');
      }
    }

    const allConfirmed = plan.derived.every(
      (item) => plan.confirmations[item.derivationId]?.status === 'confirmed',
    );
    if (allConfirmed && plan.status !== 'completed') {
      // Every non-cycle target confirmed: only now is the source branch removed.
      const at = this.now();
      plan.status = 'completed';
      plan.completedAt = at;
      plan.updatedAt = at;
      plan.sourceFinal = sourceFinalFrom(plan, at);
      await this.store.writePlan(plan);
      applyPlanToCatalog(catalog, plan);
      await this.store.writeCatalog(catalog);
    }
  }

  private resultFromPlan(plan: TransferPlan, catalog: StoredCatalog, replayed: boolean): TransferResult {
    const source = catalog.branches[plan.sourceBranchId];
    const derivedBranches = plan.derived
      .map((item) => catalog.branches[item.branchId])
      .filter((b): b is BranchRecord => Boolean(b))
      .map(explainBranch);
    return {
      operationId: plan.operationId,
      replayed,
      plan: clonePlan(plan),
      sourceBranch: explainBranch(source ?? plan.sourceAfter),
      derivedBranches,
      cycles: plan.cycles.map(cloneCycle),
      pendingDerivationIds: plan.derived
        .filter((d) => plan.confirmations[d.derivationId]?.status !== 'confirmed')
        .map((d) => d.derivationId),
    };
  }
}

function clonePlan(plan: TransferPlan): TransferPlan {
  return {
    ...plan,
    reason: { ...plan.reason },
    summaryBefore: cloneSummary(plan.summaryBefore),
    summaryAfter: cloneSummary(plan.summaryAfter),
    sourcePathBefore: [...plan.sourcePathBefore],
    targets: plan.targets.map((t) => ({ ...t })),
    derived: plan.derived.map(cloneDerived),
    cycles: plan.cycles.map(cloneCycle),
    confirmations: Object.fromEntries(
      Object.entries(plan.confirmations).map(([key, value]) => [key, { ...value }]),
    ),
    sourceAfter: cloneBranch(plan.sourceAfter),
    sourceFinal: plan.sourceFinal ? cloneBranch(plan.sourceFinal) : null,
    errors: plan.errors.map((e) => ({ ...e })),
  };
}

function cloneDerived(item: DerivedBranchPlan): DerivedBranchPlan {
  return {
    ...item,
    metadata: {
      ...item.metadata,
      reason: { ...item.metadata.reason },
      path: [...item.metadata.path],
      summary: cloneSummary(item.metadata.summary),
      decision: {
        ...item.metadata.decision,
        sourcePath: [...item.metadata.decision.sourcePath],
        checkedPath: [...item.metadata.decision.checkedPath],
        resultingPath: [...item.metadata.decision.resultingPath],
      },
    },
    branch: cloneBranch(item.branch),
  };
}

function toOperationSummary(op: StoredOperation): CatalogOperationSummary {
  return {
    operationId: op.operationId,
    sourceBranchId: op.sourceBranchId,
    sourceQueue: op.sourceQueue,
    reasonKind: op.reasonKind,
    status: op.status,
    createdAt: op.createdAt,
    targets: [...op.targets],
    derived: op.derived.map((d) => ({ ...d })),
    cycles: op.cycles.map((c) => ({
      targetQueue: c.targetQueue,
      checkedPath: [...c.checkedPath],
      realPath: [...c.realPath],
    })),
  };
}

export { decisionFromCycle, decisionFromDerivation };
