/**
 * Hybrid logical clock (HLC) timestamp value: encoding, ordering and the pure
 * state-machine transitions.
 *
 * A timestamp is `(physical, logical)`:
 *  - `physical`: milliseconds since the Unix epoch, a non-negative safe integer.
 *  - `logical`:  0..(2^logicalBits - 1) — a fixed-width counter.
 *
 * Everything in this file is pure: no wall-clock reads, no I/O, no queueing.
 */

import { InvalidTimestampError } from './errors.ts';

export interface Timestamp {
  readonly physical: number;
  readonly logical: number;
}

/** Number of logical-counter bits. Integer in [1, 53]. */
export type LogicalBits = number;

export interface ClockPolicy {
  readonly logicalBits: LogicalBits;
  readonly maxRemoteLeadMs: number;
}

export interface ClockState {
  readonly physical: number;
  readonly logical: number;
}

/** Transport-friendly representation. */
export interface InterleavedTimestamp extends Timestamp {
  readonly algorithm: 'hybrid-logical-clock';
  readonly physicalUnit: 'ms';
  readonly logicalBits: LogicalBits;
}

export interface Issued {
  readonly timestamp: Timestamp;
  readonly interleaved: InterleavedTimestamp;
}

export const MAX_LOGICAL_BITS = 53;

export function logicalCapacityFor(logicalBits: LogicalBits): number {
  if (!Number.isInteger(logicalBits) || logicalBits < 1 || logicalBits > MAX_LOGICAL_BITS) {
    throw new RangeError(`logicalBits must be an integer in [1, ${MAX_LOGICAL_BITS}]`);
  }
  return 2 ** logicalBits;
}

export function maxLogicalFor(logicalBits: LogicalBits): number {
  return logicalCapacityFor(logicalBits) - 1;
}

/** Assert the policy numbers are sane. */
export function validatePolicy(policy: ClockPolicy): ClockPolicy {
  const bits = policy.logicalBits;
  if (!Number.isInteger(bits) || bits < 1 || bits > MAX_LOGICAL_BITS) {
    throw new RangeError(
      `logicalBits must be an integer between 1 and ${MAX_LOGICAL_BITS}, received ${String(bits)}`,
    );
  }
  const lead = policy.maxRemoteLeadMs;
  if (typeof lead !== 'number' || !Number.isFinite(lead) || lead < 0) {
    throw new RangeError(
      `maxRemoteLeadMs must be a finite number >= 0, received ${String(lead)}`,
    );
  }
  return { logicalBits: bits, maxRemoteLeadMs: lead };
}

export function isValidPhysical(physical: unknown): physical is number {
  return typeof physical === 'number' && Number.isSafeInteger(physical) && physical >= 0;
}

export function isValidLogical(logical: unknown, logicalBits: LogicalBits): logical is number {
  return (
    typeof logical === 'number' &&
    Number.isInteger(logical) &&
    logical >= 0 &&
    logical < logicalCapacityFor(logicalBits)
  );
}

/** Throw `InvalidTimestampError` unless `value` fits the policy. */
export function assertTimestamp(
  value: unknown,
  logicalBits: LogicalBits,
  label = 'timestamp',
): Timestamp {
  if (typeof value !== 'object' || value === null) {
    throw new InvalidTimestampError(`${label} must be an object with physical and logical fields`);
  }
  const candidate = value as { physical?: unknown; logical?: unknown };
  if (!isValidPhysical(candidate.physical)) {
    throw new InvalidTimestampError(
      `${label}.physical must be a non-negative safe integer, received ${String(candidate.physical)}`,
    );
  }
  if (!isValidLogical(candidate.logical, logicalBits)) {
    throw new InvalidTimestampError(
      `${label}.logical must be an integer in [0, ${maxLogicalFor(logicalBits)}], ` +
        `received ${String(candidate.logical)}`,
    );
  }
  return { physical: candidate.physical, logical: candidate.logical };
}

/** Wall clock checks: finite, non-negative, safe integer milliseconds. */
export function assertWall(wall: unknown): asserts wall is number {
  if (
    typeof wall !== 'number' ||
    !Number.isFinite(wall) ||
    !Number.isSafeInteger(wall) ||
    wall < 0
  ) {
    throw new InvalidTimestampError(
      `wall clock must be a non-negative safe integer in milliseconds, received ${String(wall)}`,
    );
  }
}

/** Total order: physical first, then logical. Positive when `a` is newer. */
export function compareTimestamps(a: Timestamp, b: Timestamp): number {
  if (a.physical !== b.physical) return a.physical < b.physical ? -1 : 1;
  if (a.logical !== b.logical) return a.logical < b.logical ? -1 : 1;
  return 0;
}

export function timestampsEqual(a: Timestamp, b: Timestamp): boolean {
  return a.physical === b.physical && a.logical === b.logical;
}

/**
 * Fixed-width interleaved integer: `physical << logicalBits | logical`.
 * Exact as a BigInt for any accepted physical value.
 */
export function interleave(timestamp: Timestamp, logicalBits: LogicalBits): bigint {
  return (BigInt(timestamp.physical) << BigInt(logicalBits)) | BigInt(timestamp.logical);
}

export function deinterleave(value: bigint, logicalBits: LogicalBits): Timestamp {
  if (value < 0n) throw new InvalidTimestampError('interleaved value must be non-negative');
  const physical = value >> BigInt(logicalBits);
  if (physical > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new InvalidTimestampError('interleaved value carries an unsafe physical component');
  }
  const logical = value & ((1n << BigInt(logicalBits)) - 1n);
  return { physical: Number(physical), logical: Number(logical) };
}

export function toIssued(timestamp: Timestamp, logicalBits: LogicalBits): Issued {
  return {
    timestamp: { physical: timestamp.physical, logical: timestamp.logical },
    interleaved: {
      physical: timestamp.physical,
      logical: timestamp.logical,
      algorithm: 'hybrid-logical-clock',
      physicalUnit: 'ms',
      logicalBits,
    },
  };
}

/**
 * Thrown by the pure transitions when the logical counter would exceed the
 * configured bit width. The issuer turns this into a wait for the wall clock.
 */
export class LogicalOverflowError extends RangeError {
  readonly atPhysical: number;
  readonly logicalBits: LogicalBits;

  constructor(atPhysical: number, logicalBits: LogicalBits) {
    super(
      `logical counter exhausted at physical ${atPhysical} with ${logicalBits} bit(s); ` +
        'the wall clock must advance before another timestamp can be issued',
    );
    this.name = 'LogicalOverflowError';
    this.atPhysical = atPhysical;
    this.logicalBits = logicalBits;
  }
}

/**
 * Dry-run of a local event. The counter is reset iff the wall clock strictly
 * exceeds every known physical value (here: the local state).
 */
export function advanceLocal(state: ClockState, wall: number, logicalBits: LogicalBits): Issued {
  assertWall(wall);
  const capacity = logicalCapacityFor(logicalBits);
  if (wall > state.physical) {
    return toIssued({ physical: wall, logical: 0 }, logicalBits);
  }
  const logical = state.logical + 1;
  if (logical >= capacity) throw new LogicalOverflowError(state.physical, logicalBits);
  return toIssued({ physical: state.physical, logical }, logicalBits);
}

/**
 * Dry-run of a receive event. The physical component is the maximum of the
 * local wall clock (as observed) and all relevant known physical values — the
 * local state and the remote timestamp. The counter resets to zero only when
 * the wall clock strictly exceeds *all* known physical values; otherwise it is
 * one greater than the largest known logical counter at that physical value.
 *
 * If no counter can be chosen within the bit width, `LogicalOverflowError` is
 * thrown and the caller must wait for the wall clock to advance past the
 * saturated physical value. No wrap-around or fabricated future is possible.
 */
export function advanceReceive(
  state: ClockState,
  wall: number,
  remote: Timestamp,
  logicalBits: LogicalBits,
): Issued {
  assertWall(wall);
  const capacity = logicalCapacityFor(logicalBits);
  const physical = Math.max(wall, state.physical, remote.physical);
  if (wall > state.physical && wall > remote.physical) {
    return toIssued({ physical, logical: 0 }, logicalBits);
  }
  const logical =
    Math.max(
      physical === state.physical ? state.logical : -1,
      physical === remote.physical ? remote.logical : -1,
    ) + 1;
  if (logical >= capacity) throw new LogicalOverflowError(physical, logicalBits);
  return toIssued({ physical, logical }, logicalBits);
}

/**
 * Dry-run of an issuance whose wall clock read has already been taken. Local
 * and receive events share the same saturation rule; only their inputs differ.
 */
export function advance(
  state: ClockState,
  wall: number,
  remote: Timestamp | null,
  logicalBits: LogicalBits,
): Issued {
  return remote === null
    ? advanceLocal(state, wall, logicalBits)
    : advanceReceive(state, wall, remote, logicalBits);
}

/**
 * Whether the given timestamp has exhausted the counter at its physical value,
 * i.e. no further timestamp can be issued there until the wall clock advances.
 */
export function isSaturated(state: Timestamp, logicalBits: LogicalBits): boolean {
  return state.logical >= maxLogicalFor(logicalBits);
}
