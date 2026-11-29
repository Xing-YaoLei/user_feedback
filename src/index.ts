/**
 * Public surface of the two-choice mesh router.
 *
 * Typical usage:
 *
 * ```ts
 * import { TwoChoiceRouter, createSeededRandomSource } from "mesh-two-choice-router";
 *
 * const router = new TwoChoiceRouter({
 *   random: createSeededRandomSource(42),
 *   decayConstant: 30_000, // ms
 *   baselineLatency: 10,   // ms
 * });
 * router.addEndpoint({ id: "a", weight: 2, generation: 1 }, 0);
 * router.addEndpoint({ id: "b", weight: 1, generation: 1 }, 0);
 *
 * const decision = router.select(0);
 * // ... send the request with decision.token ...
 * router.settle(decision.token, { status: "success", latency: 8, completedAt: 25 }, 40);
 * ```
 */
export { TwoChoiceRouter } from "./router.ts";
export type { TwoChoiceRouter as Router } from "./router.ts";
export { RouterError, isRouterError } from "./errors.ts";
export type { RouterErrorCode } from "./errors.ts";
export { peakAt, scoreOf, compareScoreThenId } from "./formulas.ts";
export { WeightIndex } from "./fenwick.ts";
export {
  CryptoRandomSource,
  SeededRandomSource,
  ScriptedRandomSource,
  createSeededRandomSource,
  MAX_RANDOM_BOUND,
} from "./random.ts";
export type { RandomSource } from "./random.ts";
export type {
  AttemptOutcome,
  AttemptRejectReason,
  AttemptState,
  AttemptStatus,
  AttemptToken,
  CancelRejectReason,
  CancelResult,
  CandidateScore,
  DrawRecord,
  EndpointSpec,
  EndpointStatus,
  EndpointView,
  PeakDetail,
  RouterOptions,
  SampleRecord,
  SelectionDecision,
  SelectionReason,
  SettleResult,
} from "./types.ts";
