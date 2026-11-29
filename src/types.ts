/**
 * Public types for the discovery-view synthesis module.
 *
 * Everything here is data-in / data-out. The module never reads a clock, never
 * performs I/O and never depends on wall time: callers supply the receipt
 * timestamp for every update and the `now` value for every query.
 */

/** Stable identifier of a discovery source, e.g. "primary" or "fallback". */
export type SourceId = string;

/** Logical service name. Facts are keyed by (serviceId, instanceId). */
export type ServiceId = string;

/** A source generation number. Higher generations supersede lower ones. */
export type Generation = number;

/** Source sequence number; increments by exactly one per accepted update. */
export type SequenceNumber = number;

/**
 * An availability record. `value` is an opaque, caller-owned payload (any JSON
 * value, including `null`); the module never interprets it.
 */
export interface AvailableRecord {
  readonly kind: "value";
  readonly value: unknown;
}

/** An authoritative deletion marker for an instance. */
export interface TombstoneRecord {
  readonly kind: "tombstone";
}

export type InstanceRecord = AvailableRecord | TombstoneRecord;

/**
 * A full snapshot: the authoritative, complete contents of one source view.
 * Records are nested service -> instance id -> record. The map is exhaustive:
 * an instance absent from a snapshot means this source no longer holds a fact
 * for it, so resolution may fall back to another source.
 */
export interface SnapshotUpdate {
  readonly kind: "snapshot";
  readonly sourceId: SourceId;
  readonly generation: Generation;
  readonly sequence: SequenceNumber;
  readonly records: ReadonlyMap<ServiceId, ReadonlyMap<string, InstanceRecord>>;
  /** Validity duration in milliseconds, measured from local receipt time. */
  readonly ttlMs: number;
}

/** An incremental update: exactly one (service, instance) fact changed. */
export interface DeltaUpdate {
  readonly kind: "delta";
  readonly sourceId: SourceId;
  readonly generation: Generation;
  readonly sequence: SequenceNumber;
  readonly serviceId: ServiceId;
  readonly instanceId: string;
  /** New record, or `undefined` to drop this source's fact for the instance. */
  readonly record: InstanceRecord | undefined;
  /** Validity duration in milliseconds, measured from local receipt time. */
  readonly ttlMs: number;
}

export type SourceUpdate = SnapshotUpdate | DeltaUpdate;

/** A single update paired with the local receipt timestamp supplied by the caller. */
export interface Receipt<U extends SourceUpdate = SourceUpdate> {
  readonly update: U;
  /** Local receipt time in epoch milliseconds, supplied by the caller. */
  readonly receivedAt: number;
}

/** Where a synthesised answer came from. */
export interface SourceRef {
  readonly sourceId: SourceId;
  readonly generation: Generation;
  readonly sequence: SequenceNumber;
}

/** Why a fact lost to the winning fact. */
export type ShadowReason =
  | "lower-priority"          // a higher-priority source also held a fact
  | "overridden-by-tombstone" // the winner is an authoritative deletion marker
  | "source-unusable"         // the source holds the fact but its view is not in force
  | "preferred-source";       // the service's preferred source outranks this fact

/** A fact that was considered but lost to a higher-priority, valid fact. */
export interface ShadowedFact {
  readonly sourceId: SourceId;
  readonly priority: number;
  readonly generation: Generation;
  readonly sequence: SequenceNumber;
  readonly reason: ShadowReason;
}

export interface AvailableResolution {
  readonly serviceId: ServiceId;
  readonly instanceId: string;
  readonly state: "available";
  readonly value: unknown;
  readonly source: SourceRef;
  readonly shadowed: readonly ShadowedFact[];
}

export interface DeletedResolution {
  readonly serviceId: ServiceId;
  readonly instanceId: string;
  readonly state: "deleted";
  /** Source whose authoritative deletion marker is in force. */
  readonly source: SourceRef;
  /** Facts hidden by the deletion marker. */
  readonly shadowed: readonly ShadowedFact[];
}

export interface AbsentResolution {
  readonly serviceId: ServiceId;
  readonly instanceId: string;
  readonly state: "absent";
  /** No source contributes a fact; entries explain sources that held one. */
  readonly shadowed: readonly ShadowedFact[];
}

export type InstanceResolution = AvailableResolution | DeletedResolution | AbsentResolution;

/** Why a source is not contributing. */
export type SourceIssueReason =
  | "gap"             // an increment skipped a sequence number (out of sync)
  | "expired"         // the source's validity window closed normally
  | "source-conflict" // same generation + sequence carried different content
  | "invalid";        // the update itself was malformed

export interface SourceIssue {
  readonly sourceId: SourceId;
  readonly reason: SourceIssueReason;
  readonly generation: Generation;
  readonly sequence: SequenceNumber;
}

/** Diagnostics snapshot of one registered source. */
export interface SourceStatus {
  readonly sourceId: SourceId;
  readonly priority: number;
  /** Highest generation observed from this source, or `null`. */
  readonly generation: Generation | null;
  /** Highest sequence accepted in the active generation, or `null`. */
  readonly sequence: SequenceNumber | null;
  /**
   * Sequence of the full snapshot that grounded the held view, or `null`.
   * This is the baseline a preferred-source switch is verified against: it is
   * the *snapshot* sequence, not the higher sequence later deltas reached.
   */
  readonly snapshotSequence: SequenceNumber | null;
  /** True when the source currently contributes facts to the view. */
  readonly usable: boolean;
  /** True when a sequence gap made the whole view unusable. */
  readonly blocked: boolean;
  /** True when a held view's validity window has closed. */
  readonly expired: boolean;
  /** Local receipt instant of the accepted update that opened the window. */
  readonly receivedAt: number | null;
  /** Absolute expiry instant, or `null` when no window is open. */
  readonly expiresAt: number | null;
  readonly issue: SourceIssue | null;
}

/** The value returned by `query` / `render`. */
export interface DiscoveryView {
  readonly at: number;
  readonly instances: readonly InstanceResolution[];
  readonly sources: readonly SourceStatus[];
}

/** Per-update classification inside a batch. */
export type UpdateDisposition = "applied" | "ignored" | "rejected";

export type IgnoredReason = "outdated-generation" | "outdated-sequence" | "duplicate";

export type RejectedReason =
  | "unknown-source"
  | "invalid"
  | "gap"
  | "conflict"
  | "expired";

export interface BatchUpdateResult {
  readonly index: number;
  readonly sourceId: SourceId;
  readonly status: UpdateDisposition;
  readonly reason: IgnoredReason | RejectedReason | null;
}

/** Coarse outcome of applying one batch. */
export type BatchOutcome =
  | "applied"           // every update applied (or the batch was empty)
  | "partially-applied" // some applied, some ignored/rejected
  | "unchanged"         // nothing applied, but nothing rejected either
  | "rejected";         // nothing applied and at least one update rejected

export interface BatchResult {
  readonly outcome: BatchOutcome;
  readonly results: readonly BatchUpdateResult[];
  readonly applied: number;
  readonly ignored: number;
  readonly rejected: number;
}

/**
 * A caller's request to make one source the preferred (highest-precedence)
 * source for one service only. Other services keep the configured source
 * ordering.
 *
 * The request pins the *snapshot generation* and a *minimum snapshot sequence*
 * the caller has reviewed. It is honoured only when the target source already
 * holds a complete snapshot in that generation, at or beyond that sequence,
 * with no sequence gap after it, and whose declared validity window is still
 * open at the caller-supplied instant.
 */
export interface PreferredSourceRequest {
  readonly sourceId: SourceId;
  readonly generation: Generation;
  readonly minimumSequence: SequenceNumber;
}

/** Why a preferred-source switch was refused. Each reason is actionable. */
export type PreferredSourceRejectionReason =
  | "unknown-source"      // the target is not a configured source
  | "no-snapshot"         // the target has never established a complete snapshot
  | "gap"                 // a snapshot exists, but its continuation skipped a sequence
  | "generation-mismatch" // the held snapshot is a different generation than declared
  | "snapshot-too-old"    // the held snapshot's sequence is below the declared minimum
  | "expired";            // the target's validity window has closed at `now`

/** The exact snapshot a successful switch was verified against. */
export interface PreferredSourceSnapshot {
  readonly generation: Generation;
  readonly sequence: SequenceNumber;
}

/** What the synthesizer observed about the target when a switch was refused. */
export interface PreferredSourceObservation {
  readonly generation: Generation | null;
  readonly snapshotSequence: SequenceNumber | null;
  readonly blocked: boolean;
  readonly expiresAt: number | null;
}

export interface PreferredSourceSuccess {
  readonly ok: true;
  readonly serviceId: ServiceId;
  readonly sourceId: SourceId;
  /** The complete snapshot that satisfied the request. */
  readonly snapshot: PreferredSourceSnapshot;
  /** Previously preferred source for this service, or `null`. */
  readonly previousSourceId: SourceId | null;
}

export interface PreferredSourceFailure {
  readonly ok: false;
  readonly serviceId: ServiceId;
  readonly sourceId: SourceId;
  readonly reason: PreferredSourceRejectionReason;
  /** Human-readable explanation naming the condition that failed. */
  readonly detail: string;
  /** The conditions the caller declared. */
  readonly required: PreferredSourceRequest;
  /** What the target actually held at `now`. */
  readonly observed: PreferredSourceObservation;
}

export type PreferredSourceResult = PreferredSourceSuccess | PreferredSourceFailure;

/** Configuration for one source. */
export interface SourceConfig {
  readonly sourceId: SourceId;
  /** Lower number = higher priority. Must be unique across sources. */
  readonly priority: number;
}

export interface ConfigureOptions {
  readonly sources: readonly SourceConfig[];
}

export interface QueryOptions {
  /** Restrict the view to one service. */
  readonly serviceId?: ServiceId;
  /** Restrict the view to one instance id. */
  readonly instanceId?: string;
}
