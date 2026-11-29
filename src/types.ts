/**
 * Public type surface of the turn-based Actor runtime.
 *
 * The runtime owns scheduling, turn boundaries, call-chain re-entry and
 * generation tracking. It deliberately does NOT own:
 *  - persistence: the caller injects a {@link StateStore};
 *  - transport: the caller injects a {@link ActorTransport}.
 */

export type ActorId = string;

/** Opaque identifier of a top-level invocation / call chain. */
export type ChainId = string;

/** Identifier of one logical call on a call chain. */
export type CallId = string;

/**
 * Snapshot envelope stored by the runtime.
 * Version 0 means "actor never persisted anything yet".
 */
export interface PersistedState<S> {
  version: number;
  state: S;
}

/**
 * Persistence port, implemented by the caller.
 * `save` performs optimistic concurrency control: it must reject when
 * `expectedVersion` no longer matches the stored version.
 */
export interface StateStore<S> {
  load(actorId: ActorId): Promise<PersistedState<S> | null>;
  save(
    actorId: ActorId,
    state: S,
    expectedVersion: number,
  ): Promise<PersistedState<S>>;
}

/** Request envelope travelling along a call chain. */
export interface ActorRequest {
  /** Chain this request belongs to. All nested calls share the same chain id. */
  chainId: ChainId;
  /** Unique id of this call. */
  callId: CallId;
  /** Call id of the direct parent call (null for a chain root). */
  parentCallId: CallId | null;
  /** Actor the call is addressed to. */
  target: ActorId;
  payload: unknown;
  /**
   * Generation of the *sending* actor instance at send time.
   * The receiver stamps its own generation onto the reply so the caller can
   * prove which instance produced it.
   */
  senderGeneration: number;
  /**
   * Set when this inbound call executes a due reminder occurrence. Ordinary
   * calls leave it undefined. The runtime uses it to bind the occurrence to the
   * segment and to fold the consumption marker into the first commit.
   */
  reminder?: ReminderTrigger;
}

/** Reply envelope travelling back along a call chain. */
export interface ActorReply {
  callId: CallId;
  chainId: ChainId;
  ok: boolean;
  value?: unknown;
  error?: { name: string; message: string };
  /** Generation of the actor instance that produced this reply. */
  generation: number;
  /** State version of that instance at reply time. */
  stateVersion: number;
}

/**
 * Transport port, implemented by the caller. The implementation must deliver
 * the request to `runtime.receive(...)` (locally or over the wire) and route
 * the produced reply back; the runtime itself never touches sockets.
 */
export interface ActorTransport {
  deliver(request: ActorRequest): Promise<ActorReply>;
}

// ------------------------------------------------------------------ reminders

/** Identifier of a one-shot reminder within one logical actor. */
export type ReminderId = string;

/**
 * Lifecycle of a reminder row:
 *  - `pending`   : scheduled and not yet durably consumed or cancelled;
 *  - `consumed`  : its consumption marker landed together with a handler commit;
 *  - `cancelled` : cancelled by a handler before it was consumed.
 *
 * Rows are kept after settling on purpose: they are the tombstone that makes a
 * late trigger for an already settled occurrence a no-op.
 */
export type ReminderStatus = 'pending' | 'consumed' | 'cancelled';

/**
 * Persisted reminder row. `epoch` distinguishes successive arrangements of the
 * same `reminderId`: every (re)schedule bumps it, so a trigger issued for an
 * earlier occurrence can never settle a later one.
 */
export interface ReminderRecord {
  actorId: ActorId;
  reminderId: ReminderId;
  epoch: number;
  /** Absolute due time on the injected clock. */
  dueAt: number;
  payload: unknown;
  status: ReminderStatus;
  /** Clock value at which the row settled (consumed/cancelled), else null. */
  settledAt: number | null;
  /** Call id of the segment that consumed the occurrence (diagnostics). */
  settledByCallId: CallId | null;
}

/** Input accepted by `ctx.scheduleReminder(...)`. */
export interface ReminderScheduleInput {
  reminderId: ReminderId;
  /** Absolute due time on the same clock the runtime reports via `ctx.now()`. */
  dueAt: number;
  payload: unknown;
}

/** Reminder metadata surfaced to the handler while its occurrence executes. */
export interface ReminderInvocation {
  reminderId: ReminderId;
  epoch: number;
  dueAt: number;
  payload: unknown;
}

/**
 * A trigger asking the runtime to execute one concrete occurrence of a
 * reminder. Triggers carry the epoch so a late one for an old occurrence is
 * rejected instead of settling the current one.
 */
export interface ReminderTrigger {
  actorId: ActorId;
  reminderId: ReminderId;
  epoch: number;
  dueAt: number;
}

/** Every outcome of handing a trigger to the runtime. */
export type ReminderDeliveryStatus =
  /** The handler ran and its first commit consumed the occurrence. */
  | 'consumed'
  /** A handler commit was interrupted; the occurrence stays re-dispatchable. */
  | 'interrupted'
  /** The same occurrence was already running in this runtime. */
  | 'in-flight'
  /** No row exists for this actor/reminder. */
  | 'unknown'
  /** The row's current epoch differs: the trigger belongs to an older arrangement. */
  | 'stale-epoch'
  /** The occurrence was already consumed (or cancelled) exactly once. */
  | 'already-settled'
  /** The occurrence is not due yet on the runtime clock. */
  | 'not-due'
  /** The actor had no registered handler. */
  | 'no-handler';

export interface ReminderDeliveryResult {
  trigger: ReminderTrigger;
  status: ReminderDeliveryStatus;
  /** New state version when the consumption committed. */
  version?: number;
  /** Generation of the instance that ran (or would have run) the occurrence. */
  generation?: number;
  errorName?: string;
}

/** Atomic commit payload understood by a {@link ReminderStore}. */
export interface ReminderCommit<S> {
  actorId: ActorId;
  state: S;
  expectedVersion: number;
  /** Full replacement set of this actor's reminder rows after the commit. */
  reminders: ReminderRecord[];
}

/**
 * Persistence port with atomic reminder support.
 *
 * `saveWithReminders` MUST persist the state row AND the supplied reminder rows
 * as one unit (all-or-nothing). This is what lets the runtime land a reminder's
 * consumption marker together with the handler's first successful state write.
 */
export interface ReminderStore<S> extends StateStore<S> {
  /** All reminder rows owned by the actor, including settled tombstones. */
  loadReminders(actorId: ActorId): Promise<ReminderRecord[]>;
  /** Atomic state + reminder write with the same optimistic version check. */
  saveWithReminders(commit: ReminderCommit<S>): Promise<PersistedState<S>>;
  /** Pending rows whose `dueAt <= now`, ordered by due time then reminder id. */
  listDueReminders(now: number): Promise<ReminderRecord[]>;
  /** All pending rows across actors, ordered by due time then actor/id. */
  listPendingReminders(): Promise<ReminderRecord[]>;
}

/** Narrowing guard for stores that opted into reminder support. */
export const isReminderStore = <S>(
  store: StateStore<S>,
): store is ReminderStore<S> =>
  typeof (store as Partial<ReminderStore<S>>).loadReminders === 'function' &&
  typeof (store as Partial<ReminderStore<S>>).saveWithReminders === 'function' &&
  typeof (store as Partial<ReminderStore<S>>).listDueReminders === 'function' &&
  typeof (store as Partial<ReminderStore<S>>).listPendingReminders === 'function';

/**
 * Handler context. One context object is handed to a segment. Every turn
 * boundary invalidates state access on the previous turn; the context object
 * itself remains valid and transparently attaches to the segment's new turn
 * after an awaited actor call resumes.
 */
export interface ActorContext<S> {
  readonly actorId: ActorId;
  readonly chainId: ChainId;
  readonly callId: CallId;
  /** Generation of the instance running this segment. */
  readonly generation: number;
  /** Monotonic sequence number of the currently held turn (1-based). */
  readonly turnSeq: number;

  /**
   * Metadata of the reminder currently being executed by this segment, or
   * `null` for an ordinary inbound call. A handler must not need this to do its
   * work, but it can use it to tell a timer-driven run from a direct call.
   */
  readonly reminder: ReminderInvocation | null;

  /** Current runtime clock value (the injected clock in tests). */
  now(): number;

  /**
   * Register (or replace) a one-shot reminder owned by this actor. The write
   * is staged on the current turn and only becomes durable when the turn
   * commits atomically with the handler's state. Re-scheduling an id whose
   * previous occurrence was already consumed produces a NEW epoch, so stale
   * triggers for the old occurrence can never settle the new one.
   */
  scheduleReminder(input: ReminderScheduleInput): void;

  /** Cancel a still-pending reminder. No-op when it is absent or settled. */
  cancelReminder(reminderId: ReminderId): void;

  /** Read the in-turn working state. Throws once the turn has ended. */
  getState(): S;
  /** Mutate the in-turn working state. Throws once the turn has ended. */
  setState(next: S): void;
  /** Patch-merge helper; throws once the turn has ended. */
  patchState(patch: Partial<S>): void;

  /**
   * Invoke another actor. This commits the current turn (durably persisting
   * any dirty working state), suspends the segment and releases state access.
   * When the reply returns the scheduler grants a NEW turn before the awaited
   * promise resolves, so state access afterwards sees the committed snapshot.
   */
  call<T>(target: ActorId, payload: unknown): Promise<T>;

  /** Cooperative cancellation flag propagated from the chain root. */
  readonly cancelled: boolean;
  /** Throws {@link CancelledError} if the chain has been cancelled. */
  throwIfCancelled(): void;
}

/** Handler factory registered per logical actor id. */
export type ActorHandler<S> = (
  payload: unknown,
  ctx: ActorContext<S>,
) => Promise<unknown> | unknown;

/** Handle returned for a top-level invocation. */
export interface InvocationHandle<T> {
  readonly chainId: ChainId;
  readonly callId: CallId;
  promise: Promise<T>;
  /**
   * Cancel the whole chain: removes calls that never entered, propagates an
   * abort signal to every running descendant, and makes late replies no-ops.
   */
  cancel(reason?: string): void;
}

/**
 * Observability event stream. The runtime emits exactly these events, in the
 * order things happen, which makes turn boundaries and reply attribution
 * testable without reaching into runtime internals.
 */
export type RuntimeEvent =
  | {
      type: 'actor-activated';
      actorId: ActorId;
      generation: number;
      version: number;
    }
  | {
      type: 'turn-start';
      actorId: ActorId;
      chainId: ChainId;
      callId: CallId;
      turnSeq: number;
      generation: number;
      /** Waiters queued ahead before this turn was granted. */
      queuedBefore: number;
    }
  | {
      type: 'turn-committed';
      actorId: ActorId;
      turnSeq: number;
      generation: number;
      version: number;
      chainId: ChainId;
      callId: CallId;
      dirty: boolean;
    }
  | {
      type: 'segment-suspended';
      actorId: ActorId;
      turnSeq: number;
      chainId: ChainId;
      callId: CallId;
      downstreamCallId: CallId;
      target: ActorId;
    }
  | {
      type: 'segment-resumed';
      actorId: ActorId;
      newTurnSeq: number;
      chainId: ChainId;
      callId: CallId;
      generation: number;
    }
  | {
      type: 'call-queued';
      actorId: ActorId;
      chainId: ChainId;
      callId: CallId;
      reentrant: boolean;
    }
  | {
      type: 'call-removed';
      actorId: ActorId;
      chainId: ChainId;
      callId: CallId;
      reason: string;
    }
  | {
      type: 'call-rejected-busy';
      actorId: ActorId;
      chainId: ChainId;
      callId: CallId;
    }
  | {
      type: 'reply-delivered';
      actorId: ActorId;
      callId: CallId;
      generation: number;
      stateVersion: number;
      ok: boolean;
    }
  | {
      type: 'reply-dropped-stale';
      callId: CallId;
      reason: string;
    }
  | {
      type: 'segment-completed';
      actorId: ActorId;
      chainId: ChainId;
      callId: CallId;
      generation: number;
    }
  | {
      type: 'segment-failed';
      actorId: ActorId;
      chainId: ChainId;
      callId: CallId;
      generation: number;
      errorName: string;
    }
  | {
      type: 'chain-cancelled';
      chainId: ChainId;
      reason: string;
    }
  | {
      type: 'actor-deactivated';
      actorId: ActorId;
      generation: number;
      version: number;
    }
  | {
      type: 'reminder-scheduled';
      actorId: ActorId;
      reminderId: ReminderId;
      epoch: number;
      dueAt: number;
      /** True when this schedule superseded a previously consumed occurrence. */
      rescheduled: boolean;
    }
  | {
      type: 'reminder-cancelled';
      actorId: ActorId;
      reminderId: ReminderId;
      epoch: number;
    }
  | {
      type: 'reminder-due';
      actorId: ActorId;
      reminderId: ReminderId;
      epoch: number;
      dueAt: number;
    }
  | {
      type: 'reminder-start';
      actorId: ActorId;
      reminderId: ReminderId;
      epoch: number;
      /** Generation that picked the occurrence up (after possible reactivation). */
      generation: number;
    }
  | {
      type: 'reminder-consumed';
      actorId: ActorId;
      reminderId: ReminderId;
      epoch: number;
      /** Version of the atomic state+marker commit. */
      version: number;
      generation: number;
    }
  | {
      type: 'reminder-interrupted';
      actorId: ActorId;
      reminderId: ReminderId;
      epoch: number;
      reason: string;
      errorName: string;
      /** True when at least one turn of the attempt had already committed. */
      committedAny: boolean;
    }
  | {
      type: 'reminder-trigger-rejected';
      actorId: ActorId;
      reminderId: ReminderId;
      epoch: number;
      reason: ReminderDeliveryStatus;
    };

export type EventSink = (event: RuntimeEvent) => void;
