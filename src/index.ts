export { Rational } from "./rational.ts";
export type { RationalInput } from "./rational.ts";

export { ClockModelError } from "./errors.ts";

export {
  ClockEstimator,
  createClockEstimator,
  constraintRefKeyOf,
  estimatorFromSnapshot,
} from "./estimator.ts";
export type {
  AddProbeAccepted,
  AddProbeRejected,
  AddProbeResult,
  BoundName,
  ConstraintDescription,
  ConstraintRef,
  DeadlineResult,
  EstimatorOptions,
  FeasibleRanges,
  HalfPlaneView,
  IntervalView,
  Leg,
  NewGenerationResult,
  ProbeView,
  QueryFailure,
  RegionView,
  RemoteRangeResult,
  RemoveProbeResult,
  Snapshot,
  VertexView,
} from "./estimator.ts";

export { normalizeProbe, parseBounds, probeHalfPlanes, probeOrderViolation } from "./probe.ts";
export type { InstantInput, Probe, ProbeInput, SchedulingBounds } from "./probe.ts";

export type { HalfPlane, Region, RegionKind, Vertex } from "./geometry.ts";

export {
  driftBounds,
  microsToNanos,
  rateFromPartsPerMillion,
  remoteDeadline,
  wireToProbeInput,
} from "./adapters.ts";
export type { WireProbe } from "./adapters.ts";

/** Alias for Rational, so callers can construct exact values tersely. */
export { Rational as R } from "./rational.ts";
