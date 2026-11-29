/**
 * Public types for the rendezvous rule kernel.
 *
 * Vocabulary
 *  - Channel: a named stream of messages. A rule declares how many messages it
 *    needs from each channel.
 *  - Correlation key: messages only rendezvous with messages of the same key.
 *  - Registration sequence ("seq"): a globally monotonic, never-reused number
 *    assigned when a message registers. It is the ordering source of truth for
 *    "earliest message" and for candidate tie-breaking.
 *  - Composition: the concrete set of messages claimed by one rule revision.
 *    Reservation is all-or-nothing, so concurrent rules can never split a
 *    message between them.
 *  - Dispatch: handing a reserved composition to the asynchronous adapter.
 *    Reserving and starting are separate commits so a revocation can still
 *    return a composition that has not started.
 */

export type ChannelName = string;
export type CorrelationKey = string;
export type MessageId = string;
export type RuleId = string;
export type CompositionId = string;
export type Revision = number;

export interface Message {
  readonly id: MessageId;
  readonly correlationKey: CorrelationKey;
  /** Globally monotonic registration sequence assigned by the kernel. */
  readonly seq: number;
  readonly channel: ChannelName;
  readonly payload: unknown;
}

export interface MessageInput {
  readonly id: MessageId;
  readonly correlationKey: CorrelationKey;
  readonly channel: ChannelName;
  readonly payload?: unknown;
}

export interface RuleSpec {
  /** Stable logical identity. Registering the same id again replaces it. */
  readonly id: RuleId;
  /** Channel -> required message count. Counts must be positive integers. */
  readonly requirements: Readonly<Record<ChannelName, number>>;
  /**
   * Optional pure predicate applied while selecting candidates. A thrown error
   * is treated as "not eligible". The kernel may call it more than once for the
   * same message, so it must not have side effects.
   */
  readonly accept?: (message: Message) => boolean;
}

export interface RuleSnapshot {
  readonly id: RuleId;
  readonly revision: Revision;
  /** Channels in canonical (sorted) order. */
  readonly channels: readonly ChannelName[];
  readonly requirements: Readonly<Record<ChannelName, number>>;
  /** Global registration sequence of this rule revision. */
  readonly ruleSeq: number;
}

export interface CompositionMember {
  readonly channel: ChannelName;
  readonly message: Message;
}

export interface CandidateOrderKey {
  /** Largest registration sequence among the members. */
  readonly maxMemberSeq: number;
  readonly ruleId: RuleId;
  /** Member ids in canonical (channel-sorted, then seq) order. */
  readonly memberIds: readonly MessageId[];
}

export interface Composition {
  readonly id: CompositionId;
  readonly rule: RuleSnapshot;
  readonly correlationKey: CorrelationKey;
  /** Members in canonical (channel-sorted, then seq) order. */
  readonly members: readonly CompositionMember[];
  readonly orderKey: CandidateOrderKey;
}

/**
 * The basis for one selection decision. `considered` lists every queued message
 * per channel (in seq order); `filteredOut` lists those rejected by the rule's
 * `accept` predicate; `chosen` lists what the rule would take. `rivals` holds
 * the order keys of every other candidate in the same round, so the tie-break
 * can be recomputed from the record alone.
 */
export interface SelectionBasis {
  readonly ruleId: RuleId;
  readonly revision: Revision;
  readonly ruleSeq: number;
  readonly correlationKey: CorrelationKey;
  readonly channels: readonly ChannelName[];
  readonly considered: Readonly<Record<ChannelName, readonly MessageId[]>>;
  readonly filteredOut: Readonly<Record<ChannelName, readonly MessageId[]>>;
  readonly chosen: Readonly<Record<ChannelName, readonly MessageId[]>>;
  readonly reason: "formed" | "blocked";
  /** Set once the candidate has actually been reserved. */
  readonly compositionId?: CompositionId;
  readonly orderKey: CandidateOrderKey;
  readonly rivals: readonly CandidateOrderKey[];
}

export type ReserveSkipReason = "composition-limit";

export type ReserveBasis =
  | {
      readonly kind: "reserved";
      readonly ruleId: RuleId;
      readonly revision: Revision;
      readonly ruleSeq: number;
      readonly correlationKey: CorrelationKey;
      readonly compositionId: CompositionId;
      readonly memberIds: readonly MessageId[];
      readonly messageSeqs: readonly number[];
      readonly orderKey: CandidateOrderKey;
    }
  | {
      readonly kind: "skipped";
      readonly ruleId: RuleId;
      readonly revision: Revision;
      readonly ruleSeq: number;
      readonly correlationKey: CorrelationKey;
      readonly reason: ReserveSkipReason;
      readonly memberIds: readonly MessageId[];
      readonly orderKey: CandidateOrderKey;
      readonly limit?: "messages" | "compositions";
      readonly usage?: number;
      readonly allowed?: number;
    };

export type ReturnReason = "rule-revoked" | "rule-replaced";

export interface ReturnedMember {
  readonly messageId: MessageId;
  readonly channel: ChannelName;
  readonly correlationKey: CorrelationKey;
  /** Original registration sequence; restoration is by this seq. */
  readonly seq: number;
  readonly status: "restored";
  /** Index among all queued messages after the whole group was restored. */
  readonly position: number;
}

/**
 * A returned composition is always returned in full: no member is ever handed
 * back on its own, so no partial group can exist.
 */
export interface ReturnBasis {
  readonly kind: "returned";
  readonly ruleId: RuleId;
  readonly revision: Revision;
  readonly compositionId: CompositionId;
  readonly correlationKey: CorrelationKey;
  readonly reason: ReturnReason;
  readonly members: readonly ReturnedMember[];
  readonly complete: true;
}

export type FailureReason = "adapter-threw" | "adapter-rejected";

export interface DispatchFailure {
  readonly compositionId: CompositionId;
  readonly ruleId: RuleId;
  readonly revision: Revision;
  readonly correlationKey: CorrelationKey;
  /** The original composition, exactly as reserved and started. */
  readonly composition: Composition;
  readonly memberIds: readonly MessageId[];
  readonly memberSeqs: readonly number[];
  readonly reason: FailureReason;
  readonly error?: unknown;
  /** Started work has side effects; the kernel never retries it. */
  readonly retried: false;
}

export type DispatchStatus =
  | "reserved"
  | "started"
  | "fulfilled"
  | "failed"
  | "returned";

export interface DispatchRecord {
  readonly compositionId: CompositionId;
  readonly composition: Composition;
  readonly correlationKey: CorrelationKey;
  readonly status: DispatchStatus;
}

export interface AdapterContext {
  readonly composition: Composition;
  readonly correlationKey: CorrelationKey;
}

export type DispatchAdapter<TResult = unknown> = (
  context: AdapterContext,
) => Promise<TResult> | TResult;

/**
 * Caller-supplied caps.
 *
 * Message slots count every registered message that has not been consumed:
 * queued, reserved, and executing. Composition slots count reserved and started
 * dispatches; a slot is freed only when the dispatch exits (fulfilled, failed,
 * or returned). Caps reject new work rather than queueing it.
 *
 * The caps are global, and a blocked top candidate holds the line: while the
 * earliest candidate cannot be reserved, nothing behind it may jump ahead.
 */
export interface Limits {
  readonly maxMessages: number;
  readonly maxCompositions: number;
}

export interface MessageOccupancy {
  readonly messageId: MessageId;
  readonly correlationKey: CorrelationKey;
  readonly channel: ChannelName;
  readonly seq: number;
  readonly state: "queued" | "reserved" | "executing";
  readonly compositionId?: CompositionId;
}

export interface CompositionOccupancy {
  readonly compositionId: CompositionId;
  readonly correlationKey: CorrelationKey;
  readonly ruleId: RuleId;
  readonly revision: Revision;
  readonly status: "reserved" | "started";
}

export interface UsageSnapshot {
  readonly messages: {
    readonly total: number;
    readonly queued: number;
    readonly reserved: number;
    readonly executing: number;
  };
  readonly compositions: {
    readonly total: number;
    readonly reserved: number;
    readonly started: number;
  };
  /** Always populated per correlation key, for observability. */
  readonly perKey: Readonly<
    Record<
      CorrelationKey,
      { readonly messages: number; readonly compositions: number }
    >
  >;
  readonly messageDetails: readonly MessageOccupancy[];
  readonly compositionDetails: readonly CompositionOccupancy[];
}

export type KernelEvent =
  | { readonly type: "message-registered"; readonly message: Message }
  | {
      readonly type: "messages-registered";
      readonly messages: readonly Message[];
    }
  | { readonly type: "rule-registered"; readonly rule: RuleSnapshot }
  | {
      readonly type: "rule-replaced";
      readonly rule: RuleSnapshot;
      readonly previousRevision: Revision;
    }
  | {
      readonly type: "rule-revoked";
      readonly ruleId: RuleId;
      readonly revision: Revision;
    }
  | { readonly type: "candidate-formed"; readonly basis: SelectionBasis }
  | {
      readonly type: "composition-reserved";
      readonly basis: ReserveBasis;
      readonly record: DispatchRecord;
    }
  | { readonly type: "reserve-skipped"; readonly basis: ReserveBasis }
  | { readonly type: "composition-returned"; readonly basis: ReturnBasis }
  | { readonly type: "composition-started"; readonly record: DispatchRecord }
  | { readonly type: "composition-fulfilled"; readonly record: DispatchRecord }
  | { readonly type: "composition-failed"; readonly failure: DispatchFailure }
  | {
      readonly type: "message-consumed";
      readonly compositionId: CompositionId;
      readonly messageId: MessageId;
      /** Started messages are spent either way; a failure is never retried. */
      readonly outcome: "fulfilled" | "failed";
    }
  | {
      readonly type: "limit-exceeded";
      readonly limit: "messages" | "compositions";
      readonly usage: number;
      readonly attempted: number;
      readonly allowed: number;
    };

export type TraceEntry =
  | {
      readonly kind: "selection";
      readonly basis: SelectionBasis;
      readonly at: number;
    }
  | { readonly kind: "reserve"; readonly basis: ReserveBasis; readonly at: number }
  | { readonly kind: "return"; readonly basis: ReturnBasis; readonly at: number }
  | {
      readonly kind: "failure";
      readonly failure: DispatchFailure;
      readonly at: number;
    }
  | {
      readonly kind: "started";
      readonly compositionId: CompositionId;
      readonly ruleId: RuleId;
      readonly revision: Revision;
      readonly at: number;
    }
  | {
      readonly kind: "fulfilled";
      readonly compositionId: CompositionId;
      readonly ruleId: RuleId;
      readonly revision: Revision;
      readonly at: number;
    };

/**
 * One durable record per committed transition, appended synchronously as part
 * of the commit and before any notification. `started` is the dividing line for
 * recovery: a reservation without `started` never ran and its messages may
 * rendezvous again; a start without a terminal entry is unresolved and its
 * messages are withheld from any automatic retry.
 */
export type JournalEntry =
  | { readonly type: "message"; readonly input: MessageInput; readonly seq: number }
  | {
      readonly type: "rule";
      readonly id: RuleId;
      readonly revision: Revision;
      readonly requirements: Readonly<Record<ChannelName, number>>;
      readonly seq: number;
    }
  | { readonly type: "rule-revoked"; readonly ruleId: RuleId; readonly revision: Revision }
  | {
      readonly type: "reserved";
      readonly compositionId: CompositionId;
      readonly ruleId: RuleId;
      readonly revision: Revision;
      readonly correlationKey: CorrelationKey;
      readonly memberIds: readonly MessageId[];
    }
  | { readonly type: "returned"; readonly compositionId: CompositionId }
  | { readonly type: "started"; readonly compositionId: CompositionId }
  | { readonly type: "fulfilled"; readonly compositionId: CompositionId }
  | {
      readonly type: "failed";
      readonly compositionId: CompositionId;
      readonly reason: FailureReason;
    };

export interface StateSnapshot {
  readonly decisionClock: number;
  readonly seqClock: number;
  readonly traceDropped: number;
  readonly rules: readonly RuleSnapshot[];
  /** Every outstanding message with its occupancy, in registration order. */
  readonly outstanding: readonly MessageOccupancy[];
  /** Every composition this kernel has ever reserved, including returned ones. */
  readonly compositions: readonly DispatchRecord[];
  readonly usage: UsageSnapshot;
  readonly trace: readonly TraceEntry[];
}

export interface KernelOptions<TResult = unknown> {
  readonly limits: Limits;
  readonly adapter: DispatchAdapter<TResult>;
  /** Maximum decision records retained in the trace. Defaults to 10_000. */
  readonly traceRetention?: number;
  /**
   * Deterministic barrier between "reserved" and "started". It runs once per
   * composition, after the reservation has been committed and notified, and
   * only then is the adapter invoked. Awaiting here lets a caller interleave a
   * revocation with a pending start: if the composition is returned while the
   * barrier is pending, the adapter is never called. Hook errors are recorded
   * in `notificationErrors` and dispatch proceeds.
   */
  readonly beforeStart?: (record: DispatchRecord) => void | Promise<void>;
  /**
   * Synchronous notification hook. It runs after the state transition is
   * committed, so it may register messages or rules; such registrations queue
   * their own notifications instead of recursing. Notification errors are
   * captured in `notificationErrors` and never corrupt kernel state.
   */
  readonly notify?: (event: KernelEvent) => void;
  /**
   * Durable journal sink. Called synchronously as part of each commit, before
   * any notification, so the journal is never behind a delivered event. Sink
   * errors are captured in `notificationErrors` and do not roll back the commit
   * (the in-memory state is already consistent).
   */
  readonly journal?: (entry: JournalEntry) => void;
}

export type RevocationFailureReason = "unknown-rule" | "revision-not-active";

export interface RevocationResult {
  readonly ruleId: RuleId;
  readonly revision?: Revision;
  readonly revoked: boolean;
  readonly reason?: RevocationFailureReason;
  /** Compositions returned because they had not started. */
  readonly returned: readonly ReturnBasis[];
  /** Already-started compositions of this revision that will drain normally. */
  readonly draining: readonly CompositionId[];
}

export interface RuleReplacement {
  readonly rule: RuleSnapshot;
  readonly previousRevision?: Revision;
  readonly returned: readonly ReturnBasis[];
  readonly draining: readonly CompositionId[];
}
