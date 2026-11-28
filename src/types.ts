/**
 * Public type surface for the causal delivery engine.
 *
 * The engine is deliberately small: events arrive carrying a per-publisher
 * sequence number and a dependency vector, the filter layer contributes
 * revision-bound skip proofs, and the engine hands events to an injected
 * callback only once every causal predecessor is either actually delivered or
 * covered by a valid skip proof for the active subscription revision.
 */

export type PublisherId = string;
export type RevisionId = string;

/** A publisher is part of the fixed roster. Generations are immutable. */
export interface PublisherRegistration {
  id: PublisherId;
  /** Identity generation for this publisher. Defaults to 1. */
  generation?: number;
}

/** Input event accepted by `ingest`. */
export interface EventInput {
  publisher: PublisherId;
  /** Optional only for convenience; if present it must match the roster. */
  generation?: number;
  /** Per-publisher sequence number. Starts at 1, strictly meaningful per source. */
  seq: number;
  /**
   * Dependency vector: source publisher -> highest sequence number from that
   * source that this event causally depends on. Zero entries are ignored.
   */
  vector?: Readonly<Record<PublisherId, number>>;
  /** Payload bytes. Strings are encoded as UTF-8. */
  payload: Uint8Array | string;
}

/** The event object handed to the application delivery callback. */
export interface DeliveredEvent {
  revision: RevisionId;
  publisher: PublisherId;
  generation: number;
  seq: number;
  /** Normalized (zero-free) dependency vector, frozen. */
  vector: Readonly<Record<PublisherId, number>>;
  /** The exact payload bytes accepted at ingest time. */
  payload: Uint8Array;
  payloadBytes: number;
  /** SHA-256 hex of the payload bytes. */
  contentHash: string;
}

/**
 * Injected application callback. Resolving (or returning normally) confirms
 * delivery; only then does the actual delivery frontier advance. Throwing or
 * rejecting means "not confirmed" and leaves the event pending.
 */
export type DeliveryCallback = (event: DeliveredEvent) => void | Promise<void>;

export interface CausalDeliveryOptions {
  /** Fixed publisher roster. Strings imply generation 1. */
  publishers: readonly (PublisherId | PublisherRegistration)[];
  /** Injected application callback. */
  deliver: DeliveryCallback;
  /** Maximum backlog bytes of accepted-but-unconfirmed payloads. Default: Infinity. */
  capacityBytes?: number;
  /** Optional id for the first subscription revision. */
  initialRevision?: RevisionId;
}

export interface EventIdentity {
  publisher: PublisherId;
  generation: number;
  seq: number;
}

/**
 * A skip proof from the filter layer: in `revision`, positions
 * [fromSeq, toSeq] of `publisher` are filtered out and need not be delivered.
 *
 * If `revision` is omitted the proof is bound, at acceptance time, to the
 * revision that is current then. A proof naming any other revision is rejected
 * and never affects the current revision's state.
 */
export interface SkipProof {
  revision?: RevisionId;
  publisher: PublisherId;
  generation?: number;
  fromSeq: number;
  toSeq: number;
}

export interface MissingInterval {
  source: PublisherId;
  fromSeq: number;
  toSeq: number;
}

export interface PendingRequirementReport {
  revision: RevisionId;
  publisher: PublisherId;
  generation: number;
  seq: number;
  vector: Readonly<Record<PublisherId, number>>;
  status: "queued" | "inflight";
  /** Uncovered causal positions this event is waiting for, grouped by source. */
  missing: readonly MissingInterval[];
  /** True when `missing` is empty and the event is eligible for `drain()`. */
  ready: boolean;
}

export type IngestResult =
  | {
      status: "queued";
      revision: RevisionId;
      identity: EventIdentity;
      payloadBytes: number;
      backlogBytes: number;
    }
  | {
      status: "duplicate";
      revision: RevisionId;
      identity: EventIdentity;
    }
  | {
      status: "rejected";
      revision: RevisionId;
      identity: EventIdentity;
      reason: "capacity";
      capacityBytes: number;
      backlogBytes: number;
      payloadBytes: number;
    };

export interface SkipProofResult {
  /**
   * `applied` — the proof affects the revision it was bound to.
   * `stale`   — the proof named a retired revision; it was recorded against
   *             that revision only and cannot unlock messages in the current
   *             subscription revision.
   */
  status: "applied" | "stale";
  /** The revision the proof is bound to. */
  revision: RevisionId;
  currentRevision: RevisionId;
  publisher: PublisherId;
  generation: number;
  fromSeq: number;
  toSeq: number;
  /** Continuous covered prefix of that source within `revision`. */
  coveredPrefix: number;
}

export interface DeliveredRecord {
  revision: RevisionId;
  publisher: PublisherId;
  generation: number;
  seq: number;
  payloadBytes: number;
  contentHash: string;
}

export interface DrainResult {
  revision: RevisionId;
  /** Events actually handed to the callback and confirmed during this drain. */
  delivered: readonly DeliveredRecord[];
  /** Callback failures: the event stays pending and its bytes stay counted. */
  failed: readonly { identity: EventIdentity; error: unknown }[];
  /** Accepted-but-unconfirmed payload bytes still held after the drain. */
  backlogBytes: number;
  /** Set when the call joined an in-flight drain instead of starting one. */
  skipped?: "drain-in-progress";
  /** Set when the active revision was switched from inside the callback. */
  halted?: "revision-switched";
}

export interface SourceSnapshot {
  publisher: PublisherId;
  generation: number;
  /**
   * Largest N such that positions 1..N are all covered by confirmed delivery
   * or a valid skip proof. Gaps stop this from jumping to a higher maximum.
   */
  coveredPrefix: number;
  /** Largest N such that positions 1..N were all actually delivered and acked. */
  deliveredFrontier: number;
  pendingEvents: number;
  pendingBytes: number;
  skipRanges: readonly (readonly [number, number])[];
  deliveredRanges: readonly (readonly [number, number])[];
}

export interface RevisionSnapshot {
  revision: RevisionId;
  isCurrent: boolean;
  backlogBytes: number;
  confirmedDeliveries: number;
  pendingEvents: number;
  sources: readonly SourceSnapshot[];
}
