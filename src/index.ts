/**
 * Public module entry point for the quorum-policy verifier.
 *
 * Usage:
 *   import { verify } from "./src/index.ts";
 *   const report = verify(worldSpec, { budget: { maxFailureSets: 500_000 } });
 *   report.intersection.status;  // "holds" | "violated" | "undetermined"
 *   report.availability.status;  // "holds" | "violated" | "undetermined"
 */

export { verify, createVerifier, PolicyModelError, verifyStrategySwitch, normalizeStrategySwitch } from "./verify.ts";
export { normalizeWorld } from "./model.ts";
export type { NormalizedWorld } from "./model.ts";
export { checkIntersection } from "./intersection.ts";
export { checkAvailability } from "./availability.ts";
export { formatReport, formatStrategySwitchReport } from "./report.ts";
export { binomial, combinations } from "./combinatorics.ts";
export {
  maximalFailures,
  failedReplicasOf,
  survivorsOf,
  isLegalFailureSet,
  illegalReason,
  minimizeFailure,
} from "./failures.ts";
export { capability, quorumWitness, measureSet, policyOf } from "./quorum.ts";

export type {
  AvailabilityDetail,
  BudgetUsage,
  Capability,
  Coverage,
  DomainName,
  FailureBudget,
  FailureSet,
  IntersectionDetail,
  MixDirection,
  MixVerdict,
  PropertyResult,
  PropertyStatus,
  QuorumKind,
  QuorumPolicy,
  QuorumWitness,
  ReplicaId,
  Slack,
  SearchBudget,
  StrategyChecks,
  StrategySwitchReport,
  StrategySwitchSpec,
  StrategyVerdict,
  StrategyWeights,
  TightestSurvivor,
  VerificationReport,
  VerifyOptions,
  WorldSpec,
} from "./types.ts";
