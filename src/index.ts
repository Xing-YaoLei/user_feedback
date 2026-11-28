/**
 * Public entry points for the dead-letter transfer state module.
 *
 * Typical use:
 *
 *   const service = new DeadLetterTransferService({ directory, adapter });
 *   await service.init();
 *   await service.registerBranch({ branchId: 'b-1', queue: 'orders', ttlMs: 30_000 });
 *   const result = await service.transfer({ ... });
 *   const catalog = await service.getCatalog();
 *
 * Every branch in the catalog carries the real queue path since the last
 * explicit rejection, the compressed history summary, and the evidence for how
 * it was allowed to be re-delivered or why a candidate was judged a cycle.
 */
export { DeadLetterTransferService, applyPlanToCatalog, SimulatedCrashError } from './service.ts';
export { StateStore } from './storage.ts';
export {
  DeadLetterError,
  normalizeRequest,
  normalizeReason,
  normalizeTargets,
  stableStringify,
  utf8Bytes,
} from './normalize.ts';
export {
  branchIdFor,
  cloneBranch,
  cloneCycle,
  decisionFromCycle,
  decisionFromDerivation,
  derivationIdFor,
  explainBranch,
  planTransfer,
} from './planner.ts';
export { InMemoryTargetAdapter } from './adapters/memory-target.ts';
export type { InMemoryAdapterOptions, AcceptedDelivery } from './adapters/memory-target.ts';
export * from './types.ts';
