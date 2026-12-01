/**
 * config-rollout-batcher 公共入口。
 *
 * 典型用法（纯规划）：
 * ```js
 * import { planBatch, createInitialState } from './src/index.js';
 * const state = createInitialState(spec);
 * const plan = planBatch(state, spec);
 * console.log(plan.batch, plan.blocked);
 * ```
 *
 * 完整下发（脚本化/真实适配器）：
 * ```js
 * import { RolloutRunner, ScriptedAdapter } from './src/index.js';
 * const runner = new RolloutRunner(spec, new ScriptedAdapter(script));
 * const result = await runner.run();
 * ```
 */

export {
  RolloutValidationError,
  validateSpec,
  normalizeSpec,
  toNormalized,
  resolvePriorityOrder,
} from './spec.js';

export {
  PHASE,
  createInitialState,
  markDispatched,
  applyReceipts,
  applyOperatorAction,
} from './state.js';

export {
  groupSnapshot,
  evaluateCandidate,
  planBatch,
  formatBlockedReport,
} from './planner.js';

export { createSystemClock, createManualClock } from './clock.js';

export { RolloutRunner, RolloutStalledError } from './runner.js';

export { ScriptedAdapter } from './adapters/scripted.js';
