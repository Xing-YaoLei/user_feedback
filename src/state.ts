/**
 * Durable clock state: the last committed timestamp plus an append-only-in-
 * practice journal of every successful issuance. The journal is the record a
 * verifier can replay to check causal ordering and absence of duplicates.
 */

import {
  assertTimestamp,
  compareTimestamps,
  interleave,
  isValidPhysical,
  type ClockPolicy,
  type Timestamp,
} from './hlc.ts';
import { InvalidClockStateError } from './errors.ts';

export const STATE_VERSION = 1 as const;

export interface OverflowWait {
  /** Physical value at which the counter was exhausted. */
  readonly atPhysical: number;
  /** Wall reading that first observed the exhaustion. */
  readonly startedAtWall: number;
  /** Wall reading that lifted the wait (strictly greater than atPhysical). */
  readonly resolvedAtWall: number;
  /** Number of wall-clock polls performed. */
  readonly polls: number;
}

export interface IssuanceRecord {
  readonly seq: number;
  readonly kind: 'local' | 'receive';
  readonly timestamp: Timestamp;
  /** Exact interleaved encoding: physical << logicalBits | logical. */
  readonly interleaved: string;
  readonly wallAtEnqueue: number;
  readonly wallAtIssue: number;
  readonly remote: Timestamp | null;
  readonly overflowWait: OverflowWait | null;
  /** Audit timestamp from the injected audit clock. */
  readonly committedAt: number;
}

export interface PersistedState {
  readonly version: typeof STATE_VERSION;
  /** Last successfully issued timestamp; null before the first issuance. */
  readonly clock: Timestamp | null;
  readonly nextSeq: number;
  readonly records: readonly IssuanceRecord[];
}

export function emptyState(): PersistedState {
  return { version: STATE_VERSION, clock: null, nextSeq: 0, records: [] };
}

export function cloneState(state: PersistedState): PersistedState {
  return structuredClone(state);
}

function isOverflowWait(value: unknown, logicalBits: number): value is OverflowWait {
  if (typeof value !== 'object' || value === null) return false;
  const w = value as Record<string, unknown>;
  return (
    isValidPhysical(w.atPhysical) &&
    isValidPhysical(w.startedAtWall) &&
    isValidPhysical(w.resolvedAtWall) &&
    typeof w.polls === 'number' &&
    Number.isInteger(w.polls) &&
    w.polls >= 0 &&
    w.resolvedAtWall > w.atPhysical &&
    logicalBits >= 1
  );
}

/**
 * Validate raw persisted JSON and repair the derived fields:
 *  - `clock` is raised to the maximum journal timestamp, so a restart can
 *    never issue at or below a value that was already successfully issued.
 *  - `nextSeq` is derived from the journal.
 *
 * Structural violations — non-monotone journal, duplicate timestamps, bad
 * encodings — are treated as corrupted state and rejected.
 */
export function normalizePersistedState(raw: unknown, policy: ClockPolicy): PersistedState {
  if (typeof raw !== 'object' || raw === null) {
    throw new InvalidClockStateError('persisted state must be a JSON object');
  }
  const source = raw as Record<string, unknown>;
  if (source.version !== STATE_VERSION) {
    throw new InvalidClockStateError(
      `unsupported persisted state version ${String(source.version)}; expected ${STATE_VERSION}`,
    );
  }
  if (!Array.isArray(source.records)) {
    throw new InvalidClockStateError('persisted state records must be an array');
  }

  const records: IssuanceRecord[] = [];
  let previous: Timestamp | null = null;
  let maxSeq = -1;
  for (let index = 0; index < source.records.length; index += 1) {
    const entry = source.records[index];
    const label = `records[${index}]`;
    if (typeof entry !== 'object' || entry === null) {
      throw new InvalidClockStateError(`${label} must be an object`);
    }
    const record = entry as Record<string, unknown>;
    if (
      typeof record.seq !== 'number' ||
      !Number.isInteger(record.seq) ||
      record.seq < 0 ||
      record.seq <= maxSeq
    ) {
      throw new InvalidClockStateError(`${label}.seq must be a strictly increasing integer`);
    }
    if (record.kind !== 'local' && record.kind !== 'receive') {
      throw new InvalidClockStateError(`${label}.kind must be "local" or "receive"`);
    }
    const timestamp = assertTimestamp(record.timestamp, policy.logicalBits, `${label}.timestamp`);
    const expectedInterleaved = interleave(timestamp, policy.logicalBits).toString();
    if (record.interleaved !== undefined && record.interleaved !== expectedInterleaved) {
      throw new InvalidClockStateError(
        `${label}.interleaved does not encode its timestamp under ${policy.logicalBits} bit(s)`,
      );
    }
    if (!isValidPhysical(record.wallAtEnqueue) || !isValidPhysical(record.wallAtIssue)) {
      throw new InvalidClockStateError(`${label} carries an invalid wall-clock reading`);
    }
    if (!isValidPhysical(record.committedAt)) {
      throw new InvalidClockStateError(`${label}.committedAt must be a non-negative integer`);
    }
    const remote =
      record.remote === null || record.remote === undefined
        ? null
        : assertTimestamp(record.remote, policy.logicalBits, `${label}.remote`);
    if (record.kind === 'receive' && remote === null) {
      throw new InvalidClockStateError(`${label} is a receive record without a remote timestamp`);
    }
    const overflowWait =
      record.overflowWait === null || record.overflowWait === undefined
        ? null
        : isOverflowWait(record.overflowWait, policy.logicalBits)
          ? (record.overflowWait as OverflowWait)
          : (() => {
              throw new InvalidClockStateError(`${label}.overflowWait is malformed`);
            })();

    if (previous !== null && compareTimestamps(timestamp, previous) <= 0) {
      throw new InvalidClockStateError(
        `${label} is not strictly greater than the previous issuance; the journal is corrupted`,
      );
    }
    previous = timestamp;
    maxSeq = record.seq;
    records.push({
      seq: record.seq,
      kind: record.kind,
      timestamp,
      interleaved: expectedInterleaved,
      wallAtEnqueue: record.wallAtEnqueue,
      wallAtIssue: record.wallAtIssue,
      remote,
      overflowWait,
      committedAt: record.committedAt,
    });
  }

  let clock: Timestamp | null = null;
  if (source.clock !== null && source.clock !== undefined) {
    const candidate = assertTimestamp(source.clock, policy.logicalBits, 'clock');
    clock = candidate;
  }
  const last = records.at(-1)?.timestamp ?? null;
  if (clock === null) {
    clock = last;
  } else if (last !== null && compareTimestamps(clock, last) < 0) {
    // Never regress the persisted clock below a value that was issued.
    clock = last;
  }

  const storedNextSeq =
    typeof source.nextSeq === 'number' &&
    Number.isInteger(source.nextSeq) &&
    source.nextSeq >= 0
      ? source.nextSeq
      : 0;

  return {
    version: STATE_VERSION,
    clock,
    nextSeq: Math.max(storedNextSeq, maxSeq + 1),
    records,
  };
}
