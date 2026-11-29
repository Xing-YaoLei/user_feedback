/**
 * Public entry point for the mesh traffic planner.
 *
 * ```ts
 * import { plan } from './src/index.ts';
 *
 * const result = plan({
 *   sources: [
 *     { id: 'us-east', demand: 1200n },
 *     { id: 'eu-west', demand: 800n },
 *   ],
 *   clusters: [
 *     { id: 'us-cluster', capacity: 1000n },
 *     { id: 'eu-cluster', capacity: 900n },
 *   ],
 *   edges: [
 *     { source: 'us-east', cluster: 'us-cluster', cost: 0n },
 *     { source: 'us-east', cluster: 'eu-cluster', cost: 5n },
 *     { source: 'eu-west', cluster: 'eu-cluster', cost: 0n },
 *   ],
 * });
 * ```
 */

export { plan, replan, normaliseInput, compareIds } from './planner.ts';
export {
  verifyCut,
  verifyPlan,
  shareVector,
  compareShareVectors,
} from './verify.ts';
export type {
  CapacityCut,
  ClusterSpec,
  EdgeSpec,
  FlowAssignment,
  IntegerInput,
  PlanInput,
  PlanResult,
  PlanSummary,
  PreviousShareSpec,
  ReplanInput,
  ReplanResult,
  ReplanSummary,
  ReplanTieBreakRule,
  RouteShare,
  SourceSpec,
  TieBreakRule,
} from './types.ts';
export { TIE_BREAK, REPLAN_TIE_BREAK } from './types.ts';
export {
  toJson,
  fromJson,
  replanToJson,
  replanFromJson,
} from './json.ts';
export type { PlanJson, PlanResultJson, ReplanJson, ReplanResultJson } from './json.ts';
