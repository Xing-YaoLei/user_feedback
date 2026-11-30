/**
 * Operation types.
 *
 * An operation is the unit of replication. Every operation carries an
 * immutable identity `(replicaId, seq)`; `seq` is the monotonically increasing
 * sequence number of the replica that *originated* the operation.
 *
 * - An `add` contributes one membership token for an interest.
 * - A `retract` cancels a set of add tokens that the originating replica had
 *   already observed when it performed the retraction.
 */
import type { InterestId, OpId, SeqRange } from "./types.ts";

export interface AddOp {
  readonly kind: "add";
  readonly id: OpId;
  readonly interest: InterestId;
}

export interface RetractOp {
  readonly kind: "retract";
  readonly id: OpId;
  /**
   * Exact add identities cancelled by this retraction, snapshotted from the
   * retracting replica's local view. Add tokens this replica had not observed
   * are never in this list, so concurrent/unseen adds survive.
   */
  readonly targets: readonly OpId[];
}

export type Op = AddOp | RetractOp;

/**
 * Why an operation did (or did not) change local state.
 *
 * - `applied`         the operation took effect for the first time
 * - `duplicate`       the operation identity was already incorporated
 * - `retracted`       the add is permanently dead (a tombstone won)
 * - `settled`         the sequence number is <= the forgotten watermark
 * - `retired-identity` origin replica identity has been retired
 */
export type ApplyStatus =
  | "applied"
  | "duplicate"
  | "retracted"
  | "settled"
  | "retired-identity";

export interface ApplyOutcome {
  readonly op: OpId;
  readonly status: ApplyStatus;
}

/** Ranges of per-source sequence numbers to export. */
export type IncrementPlan = ReadonlyMap<string, readonly SeqRange[]>;
