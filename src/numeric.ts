/**
 * Exact integer magnitudes for query costs.
 *
 * Costs are accumulated as `bigint` internally, so totals beyond
 * `Number.MAX_SAFE_INTEGER` are still compared accurately. The public surface
 * exposes both a saturated `number` (for ergonomic display) and an exact
 * decimal string (`*Exact`) for callers that need full precision.
 *
 * Why this matters: a small fragment reused a few times can describe a
 * response tree with astronomically many nodes. The planner must be able to
 * decide "over budget" without materializing that tree and without losing
 * precision to floating point.
 */

/** Largest integer representable exactly by a JavaScript `number`. */
const MAX_SAFE_COST = Number.MAX_SAFE_INTEGER;

const MAX_SAFE_BIGINT = BigInt(MAX_SAFE_COST);

/**
 * Sentinel used on the `number` surface for any magnitude that cannot be
 * represented exactly. It is strictly greater than every safe integer and
 * every legal budget, so it sorts above any representable cost.
 */
const OVERSIZED_COST = Number.MAX_VALUE;

/** Whether a number is a non-negative safe integer. */
export function isCostInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/** Convert a base-cost input (number or bigint) to an exact magnitude. */
export function baseCostToMagnitude(value: number | bigint, label: string): bigint {
  if (typeof value === 'bigint') {
    if (value < 0n) throw new RangeError(`${label} must be non-negative, received ${value}`);
    return value;
  }
  if (!isCostInteger(value)) {
    throw new RangeError(`${label} must be a non-negative safe integer, received ${String(value)}`);
  }
  return BigInt(value);
}

/** Format a non-negative `bigint` as an exact decimal string. */
export function formatExact(value: bigint): string {
  if (value < 0n) throw new RangeError('cost magnitudes must be non-negative');
  return value.toString(10);
}

/** Saturate a `bigint` magnitude to the public `number` surface. */
export function saturate(value: bigint): number {
  if (value < 0n) throw new RangeError('cost magnitudes must be non-negative');
  return value <= MAX_SAFE_BIGINT ? Number(value) : OVERSIZED_COST;
}

/** Whether a `bigint` magnitude is exactly representable as a `number`. */
export function isExact(value: bigint): boolean {
  return value >= 0n && value <= MAX_SAFE_BIGINT;
}

/** The result of interpreting a caller-supplied budget. */
export type BudgetParse =
  | { readonly ok: true; readonly budget: bigint }
  | { readonly ok: false; readonly message: string };

/** Interpret a caller-supplied budget as an exact non-negative integer. */
export function parseBudget(value: number | bigint | undefined): BudgetParse {
  if (value === undefined) return { ok: false, message: 'no budget supplied' };
  if (typeof value === 'bigint') {
    if (value < 0n) {
      return { ok: false, message: `maxCost must be non-negative, received ${value}` };
    }
    return { ok: true, budget: value };
  }
  if (!isCostInteger(value)) {
    return {
      ok: false,
      message: `maxCost must be a non-negative safe integer or bigint, received ${String(value)}`,
    };
  }
  return { ok: true, budget: BigInt(value) };
}

