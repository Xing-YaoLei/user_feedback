import { RouterError } from "./errors.ts";

/**
 * Validates the immutable endpoint identity used by every bookkeeping
 * structure. IDs are opaque non-empty strings so callers can use hostnames,
 * ULIDs or synthetic test names without the router assuming a shape.
 */
export function assertEndpointId(id: unknown): string {
  if (typeof id !== "string" || id.length === 0) {
    throw new RouterError(
      "invalid-endpoint-id",
      "endpoint id must be a non-empty string",
      { id: String(id) },
    );
  }
  return id;
}

/**
 * Weight is a positive integer. The router sums weights and draws integers in
 * `[0, totalWeight)`, so zero, negatives and fractions are rejected up front
 * rather than producing an unreachable or skewed endpoint.
 */
export function assertWeight(weight: unknown): number {
  if (
    typeof weight !== "number" ||
    !Number.isSafeInteger(weight) ||
    weight <= 0
  ) {
    throw new RouterError(
      "invalid-weight",
      "endpoint weight must be a positive integer",
      { weight: String(weight) },
    );
  }
  return weight;
}

/**
 * Generation is compared with `===` on a non-negative safe integer, so a
 * restart that increments the counter cannot be confused with its predecessor.
 */
export function assertGeneration(generation: unknown): number {
  if (
    typeof generation !== "number" ||
    !Number.isSafeInteger(generation) ||
    generation < 0
  ) {
    throw new RouterError(
      "invalid-generation",
      "endpoint generation must be a non-negative integer",
      { generation: String(generation) },
    );
  }
  return generation;
}

/**
 * The latency baseline is a positive finite duration that seeds the decaying
 * maximum, so a brand-new endpoint is not scored as infinitely fast.
 */
export function assertBaseline(baseline: unknown): number {
  if (
    typeof baseline !== "number" ||
    !Number.isFinite(baseline) ||
    baseline <= 0
  ) {
    throw new RouterError(
      "invalid-baseline",
      "latency baseline must be a finite positive number",
      { baseline: String(baseline) },
    );
  }
  return baseline;
}

/**
 * Timestamps come from one caller-chosen monotonic clock. Negative or
 * non-finite values would make the exponential state meaningless, so they are
 * rejected instead of silently producing NaN scores.
 */
export function assertFiniteNonNegative(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RouterError(
      "invalid-time",
      `${label} must be a finite non-negative number`,
      { [label]: String(value) },
    );
  }
  return value;
}

export function assertLatency(latency: unknown): number {
  if (typeof latency !== "number" || !Number.isFinite(latency) || latency < 0) {
    throw new RouterError(
      "invalid-latency",
      "sample latency must be a finite non-negative number",
      { latency: String(latency) },
    );
  }
  return latency;
}
