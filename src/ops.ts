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
import type { InterestId, OpId, SeqRange, SubscriptionId } from "./types.ts";

export interface AddOp {
  readonly kind: "add";
  readonly id: OpId;
  readonly interest: InterestId;
}

/**
 * Rebind a *subscription* (a stable business identity) to an interest topic.
 *
 * A subscription id never changes, but the topic it points at can be rebound
 * concurrently in different regions. Bindings are a last-writer-wins register
 * ordered by:
 *
 *   1. `revision` — a rebind issued after observing a newer binding must carry
 *      a strictly higher revision (causal order is enforced locally), and
 *   2. the originating replica identity — concurrent rebinds at the same
 *      revision are decided deterministically by the stable replica id.
 *
 * The same `(revision, replicaId)` tie-break is used by incremental replay and
 * by checkpoint import, so every view selects the same topic.
 */
export interface BindOp {
  readonly kind: "bind";
  readonly id: OpId;
  readonly subscription: SubscriptionId;
  readonly interest: InterestId;
  readonly revision: number;
}

/** A subscription's currently selected topic, with its ordering evidence. */
export interface BindingValue {
  readonly subscription: SubscriptionId;
  readonly interest: InterestId;
  readonly revision: number;
  readonly id: OpId;
}

/**
 * Total order over bindings: higher revision wins, then the lexicographically
 * greater (stable) replica id, then the greater sequence number as a
 * deterministic last resort.
 */
export function compareBindings(a: BindingValue, b: BindingValue): number {
  if (a.revision !== b.revision) return a.revision - b.revision;
  if (a.id.replicaId !== b.id.replicaId) {
    return a.id.replicaId < b.id.replicaId ? -1 : 1;
  }
  return a.id.seq - b.id.seq;
}

/** True when `candidate` should replace `current` (missing current loses). */
export function bindingOutranks(
  candidate: BindingValue,
  current: BindingValue | undefined,
): boolean {
  return current === undefined || compareBindings(candidate, current) > 0;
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

export type Op = AddOp | BindOp | RetractOp;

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
