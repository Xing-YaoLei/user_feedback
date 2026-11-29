/**
 * Turn-based reentrant Actor runtime.
 *
 * Lifecycle of one inbound call:
 *
 *   receive(request)
 *     -> activation (load state / reuse live instance / reject stale generation)
 *     -> scheduler.acquire(...)        // queue or re-enter
 *     -> turn #n starts, handler runs with a bound context
 *     -> ctx.call(other)               // commit turn -> persist -> suspend
 *        ... downstream calls run on the same chain, may re-enter this actor ...
 *     -> reply returns -> scheduler.acquireResume() -> turn #n+1 starts
 *     -> handler returns -> final commit -> reply envelope
 *
 * Every awaited actor call is therefore a full turn boundary: committed
 * mutations are visible to descendants and to later foreign chains, while a
 * handler failure after a resume can never roll back already committed turns.
 */

import { ContextImpl, type TurnBinding } from './context.ts';
import {
  ActorBusyError,
  ActorRuntimeError,
  CancelledError,
  ReminderError,
  StaleReplyError,
  StateConflictError,
  TurnEndedError,
} from './errors.ts';
import {
  applyConsumptionMarker,
  cloneReminder,
  remindersToRows,
} from './reminders.ts';
import { ActorCellScheduler, type Segment, type Turn } from './scheduler.ts';
import {
  isReminderStore,
  type ActorHandler,
  type ActorId,
  type ActorReply,
  type ActorRequest,
  type ActorTransport,
  type CallId,
  type ChainId,
  type EventSink,
  type InvocationHandle,
  type PersistedState,
  type ReminderDeliveryResult,
  type ReminderDeliveryStatus,
  type ReminderId,
  type ReminderRecord,
  type ReminderStore,
  type ReminderTrigger,
  type RuntimeEvent,
  type StateStore,
} from './types.ts';

interface Instance<S> {
  generation: number;
  state: S;
  version: number;
  scheduler: ActorCellScheduler;
  /**
   * This actor's reminder table as currently known: the last durable snapshot
   * plus nothing yet uncommitted (staged rows live on the live turn binding).
   * Kept in memory so `scheduleReminder` can bump epochs synchronously.
   */
  reminders: Map<ReminderId, ReminderRecord>;
}

interface SegmentImpl<S> extends Segment {
  instance: Instance<S>;
  context: ContextImpl<S>;
  /** Latest binding, invalidated (live=false) the moment the turn ends. */
  binding: TurnBinding<S> | null;
  resolveReply: (reply: ActorReply) => void;
  settled: boolean;
  cancelReason: string | null;
  /** Outbound calls this segment currently awaits. */
  pendingOutbound: Set<CallId>;
  /** Reminder occurrence this segment executes, if any. */
  reminder: ReminderTrigger | null;
  /** True once the occurrence's consumption marker landed with a commit. */
  consumed: boolean;
  /** State version of the committing turn that landed the marker. */
  consumptionVersion: number | null;
  /** True once any turn of this segment committed durably (incl. reminders). */
  committedAny: boolean;
}

interface ChainRecord {
  cancelled: boolean;
  reason: string | null;
  segments: Set<SegmentImpl<any>>;
}

interface CallNode {
  callId: CallId;
  chainId: ChainId;
  parentCallId: CallId | null;
  target: ActorId;
  aborted: boolean;
}

/**
 * Controllable await point for an outbound call. The transport promise feeds
 * the gate, but cancellation can settle it first; a late transport result is
 * then dropped as stale.
 */
interface OutboundGate {
  segment: SegmentImpl<any>;
  settled: boolean;
  promise: Promise<ActorReply>;
  resolve: (reply: ActorReply) => void;
  reject: (error: Error) => void;
}

let segmentSeq = 0;
const newSegmentId = (): string => `seg-${++segmentSeq}`;
let callSeq = 0;
const newCallId = (): string => `call-${++callSeq}`;
let chainSeq = 0;
const newChainId = (): string => `chain-${++chainSeq}`;

export interface RuntimeOptions<S> {
  store: StateStore<S>;
  transport: ActorTransport;
  handlers: Record<ActorId, ActorHandler<S>>;
  initialState: (actorId: ActorId) => S;
  eventSink?: EventSink;
  /** Optional automatic unload delay after an actor becomes idle (ms). */
  idleUnloadDelayMs?: number;
  /**
   * Clock used for reminder due times. Defaults to `Date.now`. Tests inject a
   * controllable clock so due-time races are deterministic.
   */
  clock?: () => number;
  /**
   * When true, the runtime runs a real timer that fires due reminders. The
   * timer is unref'd so it never keeps the process alive; tests normally leave
   * this off and call {@link ActorRuntime.fireDueReminders} explicitly.
   */
  reminderTimer?: boolean;
  /**
   * Optional factory for the reminder trigger id/chain. Defaults are random.
   * Present so tests can make chain ids deterministic if needed.
   */
  reminderChainId?: () => ChainId;
}

/** Options for handing one reminder occurrence to the runtime. */
export interface ReminderDeliveryOptions {
  /**
   * Chain id to run the occurrence on. Defaults to a fresh chain, so a late
   * trigger can never attach to a still-running business chain.
   */
  chainId?: ChainId;
  /** Force the trigger even if `dueAt` is still in the future. */
  force?: boolean;
}

let reminderAttemptSeq = 0;
const newReminderChainId = (): string => `reminder-chain-${++reminderAttemptSeq}`;
const reminderKey = (
  actorId: ActorId,
  reminderId: ReminderId,
  epoch: number,
): string => `${actorId}\u0000${reminderId}\u0000${epoch}`;

export class ActorRuntime<S> {
  private readonly instances = new Map<ActorId, Instance<S>>();
  private readonly chains = new Map<ChainId, ChainRecord>();
  /** callId -> node, for ancestry tests and cancellation propagation. */
  private readonly callNodes = new Map<CallId, CallNode>();
  /** callId -> controllable gate for the segment awaiting the reply. */
  private readonly outboundGates = new Map<CallId, OutboundGate>();
  private readonly idleTimers = new Map<ActorId, ReturnType<typeof setTimeout>>();
  private readonly idleDelayMs: number;
  private readonly generationCounter = new Map<ActorId, number>();
  private readonly opts: RuntimeOptions<S>;
  private readonly clock: () => number;
  private readonly reminderStore: ReminderStore<S> | null;
  /** Occurrences currently being executed by this runtime, keyed by ack key. */
  private readonly remindersInFlight = new Set<string>();
  /** Occurrences already settled by this runtime (fast local short-circuit). */
  private readonly remindersSettled = new Set<string>();
  /** Segments of reminder invocations, kept past settle for result inspection. */
  private readonly reminderSegments = new Map<CallId, SegmentImpl<S>>();
  private readonly reminderChainFactory: () => ChainId;
  private reminderTimerHandle: ReturnType<typeof setTimeout> | null = null;
  /** Set when the timer must be recomputed (a row was staged or settled). */
  private reminderTimerDirty = false;
  /** True after {@link dispose}; prevents re-arming a stopped timer. */
  private reminderTimerDisposed = false;

  constructor(opts: RuntimeOptions<S>) {
    this.opts = opts;
    this.idleDelayMs = opts.idleUnloadDelayMs ?? 0;
    this.clock = opts.clock ?? Date.now;
    this.reminderStore = isReminderStore(opts.store) ? opts.store : null;
    this.reminderChainFactory = opts.reminderChainId ?? newReminderChainId;
    if (this.reminderStore && opts.reminderTimer) this.armReminderTimer();
  }

  /** True when the injected store can persist reminders atomically. */
  get remindersEnabled(): boolean {
    return this.reminderStore !== null;
  }

  // ---------------------------------------------------------------- public

  /**
   * Entry point used by the injected transport for every inbound request,
   * including nested calls on an existing chain.
   */
  async receive(request: ActorRequest): Promise<ActorReply> {
    return await this.runInbound(request);
  }

  /** Start a top-level invocation: a fresh chain rooted at `target`. */
  invoke<T = unknown>(target: ActorId, payload: unknown): InvocationHandle<T> {
    const chainId = newChainId();
    const callId = newCallId();
    this.chains.set(chainId, {
      cancelled: false,
      reason: null,
      segments: new Set(),
    });
    this.callNodes.set(callId, {
      callId,
      chainId,
      parentCallId: null,
      target,
      aborted: false,
    });
    const request: ActorRequest = {
      chainId,
      callId,
      parentCallId: null,
      target,
      payload,
      senderGeneration: -1,
    };
    const promise = this.runInbound(request).then((reply) => {
      if (!reply.ok) throw this.toError(reply.error);
      return reply.value as T;
    });
    return {
      chainId,
      callId,
      promise,
      cancel: (reason = 'cancelled by caller'): void =>
        this.cancelChain(chainId, reason),
    };
  }

  /**
   * Cancel a whole call chain.
   *  - queued calls that never entered are removed and rejected;
   *  - suspended segments' awaited calls reject immediately with
   *    {@link CancelledError} and the segments unwind;
   *  - replies arriving afterwards are dropped as stale and cannot revive
   *    segments whose promises have already settled.
   */
  cancelChain(chainId: ChainId, reason = 'cancelled'): void {
    const chain = this.chains.get(chainId);
    if (!chain || chain.cancelled) return;
    chain.cancelled = true;
    chain.reason = reason;
    this.emit({ type: 'chain-cancelled', chainId, reason });

    // Abort every call node: requests not yet entered fail at the receive gate.
    for (const node of this.callNodes.values()) {
      if (node.chainId === chainId) node.aborted = true;
    }

    // Remove queued waiters belonging to this chain.
    for (const inst of this.instances.values()) {
      inst.scheduler.purgeCancelledWaiters(
        reason,
        (r) => new CancelledError(r),
      );
    }

    // Reject the outbound awaits of suspended segments on this chain.
    for (const seg of [...chain.segments]) {
      seg.cancelReason = reason;
      if (seg.settled) continue;
      for (const callId of seg.pendingOutbound) {
        const gate = this.outboundGates.get(callId);
        if (gate && !gate.settled) {
          gate.settled = true;
          gate.reject(new CancelledError(reason));
        }
        const node = this.callNodes.get(callId);
        this.emit({
          type: 'call-removed',
          actorId: node?.target ?? seg.actorId,
          chainId,
          callId,
          reason,
        });
      }
      seg.instance.scheduler.cancelSuspension(seg.id);
    }
  }

  /**
   * Persist and unload an idle actor. Its next call reactivates a NEW
   * generation; replies stamped by the old instance are rejected so they can
   * never mutate the new one.
   */
  async deactivate(actorId: ActorId): Promise<void> {
    const inst = this.instances.get(actorId);
    if (!inst) return;
    if (!inst.scheduler.isIdle) {
      throw new ActorRuntimeError(
        `Cannot deactivate "${actorId}": actor is not idle ` +
          `(${JSON.stringify(inst.scheduler.debugState())}).`,
      );
    }
    const timer = this.idleTimers.get(actorId);
    if (timer) clearTimeout(timer);
    this.idleTimers.delete(actorId);
    // Only write when the in-memory instance is ahead of the last durable
    // snapshot (e.g. an actor whose only turn made no changes is already
    // fully persisted); this keeps version numbers free of no-op saves.
    const persisted = await this.opts.store.load(actorId);
    if (!persisted || persisted.version < inst.version) {
      await this.opts.store.save(actorId, inst.state, inst.version);
    }
    this.instances.delete(actorId);
    this.emit({
      type: 'actor-deactivated',
      actorId,
      generation: inst.generation,
      version: inst.version,
    });
  }

  /** Number of live (loaded) actor instances. */
  get liveActorCount(): number {
    return this.instances.size;
  }

  /** Test/diagnostics hook. */
  debugActor(actorId: ActorId): unknown {
    const inst = this.instances.get(actorId);
    return inst
      ? {
          generation: inst.generation,
          version: inst.version,
          scheduler: inst.scheduler.debugState(),
          reminders: [...inst.reminders.values()].map((row) => cloneReminder(row)),
        }
      : null;
  }

  // ----------------------------------------------------------- reminders

  /**
   * Run one occurrence of a reminder trigger. This is the single entry point
   * used both by {@link fireDueReminders} and by tests/callers simulating an
   * out-of-band timer delivery (including a LATE one for an old instance).
   *
   * The trigger is validated against durable reminder rows, not against live
   * instances: a due occurrence re-activates the actor if it was unloaded. The
   * consumption marker lands atomically with the handler's FIRST successful
   * state write; a failure before that leaves the occurrence pending (and thus
   * re-dispatchable), a success makes every later trigger for it a no-op.
   */
  async deliverReminder(
    trigger: ReminderTrigger,
    options: ReminderDeliveryOptions = {},
  ): Promise<ReminderDeliveryResult> {
    const base: ReminderDeliveryResult = { trigger };
    if (!this.reminderStore) {
      return this.rejectReminder(base, 'unknown', 'store has no reminder support');
    }
    const key = reminderKey(trigger.actorId, trigger.reminderId, trigger.epoch);
    if (this.remindersInFlight.has(key)) {
      return this.rejectReminder(base, 'in-flight', 'occurrence already running');
    }
    if (!options.force && trigger.dueAt > this.clock()) {
      return this.rejectReminder(base, 'not-due', 'dueAt is in the future');
    }

    // Durability is the source of truth, even if this runtime believes the
    // actor is live at a different generation or version. Epoch is checked
    // BEFORE status so a late trigger for an old arrangement reports
    // `stale-epoch` rather than the vaguer `already-settled`.
    const durable = await this.reminderStore.loadReminders(trigger.actorId);
    const row = durable.find((r) => r.reminderId === trigger.reminderId) ?? null;
    if (!row) return this.rejectReminder(base, 'unknown', 'no reminder row');
    if (row.epoch !== trigger.epoch) {
      return this.rejectReminder(base, 'stale-epoch', 'trigger belongs to an older occurrence');
    }
    if (row.status !== 'pending') {
      return this.rejectReminder(base, 'already-settled', `row is ${row.status}`);
    }
    if (!options.force && row.dueAt > this.clock()) {
      return this.rejectReminder(base, 'not-due', 'row is not due yet');
    }
    if (!this.opts.handlers[trigger.actorId]) {
      return this.rejectReminder(base, 'no-handler', 'no handler registered');
    }

    this.remindersInFlight.add(key);
    try {
      return await this.runReminderOccurrence(trigger, row, options);
    } finally {
      this.remindersInFlight.delete(key);
    }
  }

  /**
   * Scan the store for pending reminders that are due at `now` (or by the
   * runtime clock) and deliver them. Returns one result per trigger, in due
   * order. Safe to call from a timer tick or a test driver.
   */
  async fireDueReminders(now = this.clock()): Promise<ReminderDeliveryResult[]> {
    if (!this.reminderStore) return [];
    const due = await this.reminderStore.listDueReminders(now);
    const results: ReminderDeliveryResult[] = [];
    for (const row of due) {
      if (this.remindersSettled.has(reminderKey(row.actorId, row.reminderId, row.epoch))) {
        continue;
      }
      results.push(
        await this.deliverReminder(
          {
            actorId: row.actorId,
            reminderId: row.reminderId,
            epoch: row.epoch,
            dueAt: row.dueAt,
          },
          { force: true },
        ),
      );
    }
    return results;
  }

  /** Persisted reminder rows for an actor (including settled tombstones). */
  async peekReminders(actorId: ActorId): Promise<ReminderRecord[]> {
    if (!this.reminderStore) return [];
    return await this.reminderStore.loadReminders(actorId);
  }

  /** Stop the optional reminder timer (idempotent). */
  dispose(): void {
    this.reminderTimerDisposed = true;
    if (this.reminderTimerHandle) {
      clearTimeout(this.reminderTimerHandle);
      this.reminderTimerHandle = null;
    }
  }

  // ------------------------------------------------------ reminder internals

  private async runReminderOccurrence(
    trigger: ReminderTrigger,
    row: ReminderRecord,
    options: ReminderDeliveryOptions,
  ): Promise<ReminderDeliveryResult> {
    this.emit({
      type: 'reminder-due',
      actorId: trigger.actorId,
      reminderId: trigger.reminderId,
      epoch: trigger.epoch,
      dueAt: row.dueAt,
    });

    const chainId = options.chainId ?? this.reminderChainFactory();
    const callId = newCallId();
    this.chains.set(chainId, { cancelled: false, reason: null, segments: new Set() });
    this.callNodes.set(callId, {
      callId,
      chainId,
      parentCallId: null,
      target: trigger.actorId,
      aborted: false,
    });
    const request: ActorRequest = {
      chainId,
      callId,
      parentCallId: null,
      target: trigger.actorId,
      payload: row.payload,
      senderGeneration: -1,
      reminder: trigger,
    };

    // Re-activate if needed: the occurrence may fire long after an unload.
    const inst = await this.activate(trigger.actorId);
    this.emit({
      type: 'reminder-start',
      actorId: trigger.actorId,
      reminderId: trigger.reminderId,
      epoch: trigger.epoch,
      generation: inst.generation,
    });

    const reply = await this.runInbound(request);
    const segment = this.reminderSegments.get(callId) ?? null;
    this.reminderSegments.delete(callId);

    // Settlement is decided by whether the consumption marker landed with a
    // commit, NOT by whether every later turn succeeded: once the first commit
    // consumed the occurrence, even a later failure leaves it settled.
    if (segment?.consumed) {
      return {
        trigger,
        status: 'consumed',
        version: segment.consumptionVersion ?? reply.stateVersion,
        generation: reply.generation,
      };
    }
    if (reply.ok) {
      // The handler completed without a state write that carried the marker.
      // Either it did nothing dirty (settle now with a marker-only commit) or it
      // replaced/cancelled its own occurrence in the same turn.
      const settled = await this.forceConsumption(trigger);
      if (settled !== null) {
        return {
          trigger,
          status: 'consumed',
          version: settled,
          generation: reply.generation,
        };
      }
      // Superseded by the handler's own replace/cancel within this turn.
      return {
        trigger,
        status: 'already-settled',
        version: reply.stateVersion,
        generation: reply.generation,
      };
    }

    const errorName = reply.error?.name ?? 'Error';
    this.emit({
      type: 'reminder-interrupted',
      actorId: trigger.actorId,
      reminderId: trigger.reminderId,
      epoch: trigger.epoch,
      reason: reply.error?.message ?? 'handler failed',
      errorName,
      committedAny: segment?.committedAny ?? false,
    });
    return {
      trigger,
      status: 'interrupted',
      generation: reply.generation,
      errorName,
    };
  }

  /**
   * Land the consumption marker alone, when a handler finished without any
   * dirty state. Uses the plain versioned save with the current state so the
   * marker still rides a durable version bump.
   */
  private async forceConsumption(
    trigger: ReminderTrigger,
  ): Promise<number | null> {
    const inst = this.instances.get(trigger.actorId);
    if (!inst || !this.reminderStore) return null;
    if (this.remindersSettled.has(reminderKey(trigger.actorId, trigger.reminderId, trigger.epoch))) {
      return inst.version;
    }
    const map = new Map(
      [...inst.reminders.values()].map((row) => [row.reminderId, cloneReminder(row)]),
    );
    const outcome = applyConsumptionMarker(
      remindersToRows(map),
      trigger,
      this.clock(),
      'forced-consumption',
    );
    if (!outcome.applied) {
      // Nothing to settle here: either the handler replaced/cancelled its own
      // occurrence this turn, or it was already settled. Neither is a
      // successful consumption by this attempt.
      return null;
    }
    for (const row of outcome.rows) map.set(row.reminderId, row);
    const persisted = await this.reminderStore.saveWithReminders({
      actorId: trigger.actorId,
      state: inst.state,
      expectedVersion: inst.version,
      reminders: remindersToRows(map),
    });
    inst.reminders = map;
    inst.version = persisted.version;
    this.remindersSettled.add(
      reminderKey(trigger.actorId, trigger.reminderId, trigger.epoch),
    );
    this.emit({
      type: 'reminder-consumed',
      actorId: trigger.actorId,
      reminderId: trigger.reminderId,
      epoch: trigger.epoch,
      version: persisted.version,
      generation: inst.generation,
    });
    return persisted.version;
  }

  private rejectReminder(
    base: ReminderDeliveryResult,
    status: ReminderDeliveryStatus,
    reason: string,
  ): ReminderDeliveryResult {
    this.emit({
      type: 'reminder-trigger-rejected',
      actorId: base.trigger.actorId,
      reminderId: base.trigger.reminderId,
      epoch: base.trigger.epoch,
      reason: status,
    });
    return { ...base, status };
  }

  /** Called by the context when a row is staged within a live turn. */
  private noteScheduled(
    actorId: ActorId,
    row: ReminderRecord,
    replaced: boolean,
    rescheduled: boolean,
  ): void {
    // Do NOT touch inst.reminders here: it is the committed/durable view. The
    // staged row lives on the turn binding and only becomes visible on commit.
    // The timer may have stopped because nothing was pending: re-arm it.
    this.reminderTimerDirty = true;
    this.scheduleReminderTick();
    this.emit({
      type: 'reminder-scheduled',
      actorId,
      reminderId: row.reminderId,
      epoch: row.epoch,
      dueAt: row.dueAt,
      rescheduled: replaced && rescheduled,
    });
  }

  private noteCancelled(actorId: ActorId, row: ReminderRecord): void {
    this.emit({
      type: 'reminder-cancelled',
      actorId,
      reminderId: row.reminderId,
      epoch: row.epoch,
    });
  }

  private armReminderTimer(): void {
    const tick = async (): Promise<void> => {
      this.reminderTimerHandle = null;
      try {
        await this.fireDueReminders();
      } catch {
        // Timer ticks are best-effort; explicit fireDueReminders surfaces errors.
      }
      // Force a reschedule: rows may remain pending (other due times) or new
      // rows may have been committed by the occurrences we just ran.
      this.reminderTimerDirty = true;
      this.scheduleReminderTick();
    };
    const scheduleNext = async (): Promise<void> => {
      if (!this.reminderStore || this.reminderTimerDisposed) return;
      if (this.reminderTimerHandle) {
        clearTimeout(this.reminderTimerHandle);
        this.reminderTimerHandle = null;
      }
      const pending = await this.reminderStore.listPendingReminders();
      if (pending.length === 0 || this.reminderTimerDisposed) return;
      const delay = Math.max(
        0,
        Math.min(pending[0].dueAt - this.clock(), 2_147_483_647),
      );
      this.reminderTimerHandle = setTimeout(() => void tick(), delay);
      this.reminderTimerHandle.unref?.();
      this.reminderTimerDirty = false;
    };
    this.scheduleReminderTick = () => {
      // Only recompute when a timer is armed or something changed; this keeps
      // idle runtimes from polling the store.
      if (!this.reminderTimerDirty && !this.reminderTimerHandle) return;
      void scheduleNext().catch(() => undefined);
    };
    this.reminderTimerDirty = true;
    this.scheduleReminderTick();
  }

  /** Set by {@link armReminderTimer}; a no-op otherwise. */
  private scheduleReminderTick: () => void = () => undefined;

  // ------------------------------------------------------------- inbound

  private async runInbound(request: ActorRequest): Promise<ActorReply> {
    const node = this.callNodes.get(request.callId);
    const { chainId } = request;
    const chain = this.chains.get(chainId);

    // Cancelled / aborted before entry: the call never starts a segment.
    if (chain?.cancelled || node?.aborted) {
      const reason = chain?.reason ?? 'aborted before entry';
      this.emit({
        type: 'call-removed',
        actorId: request.target,
        chainId,
        callId: request.callId,
        reason,
      });
      return this.errorReply(request, new CancelledError(reason));
    }

    const inst = await this.activate(request.target);

    let resolveReply!: (reply: ActorReply) => void;
    const replyPromise = new Promise<ActorReply>(
      (resolve) => (resolveReply = resolve),
    );

    const context = new ContextImpl<S>(
      request.target,
      chainId,
      request.callId,
      inst.generation,
      () => this.chains.get(chainId)?.cancelled ?? false,
      (target, payload) => this.dispatchOutbound(segment, target, payload),
      {
        now: () => this.clock(),
        remindersSupported: () => this.reminderStore !== null,
        currentReminders: (actorId) =>
          [...(this.instances.get(actorId)?.reminders.values() ?? [])],
        onScheduled: (actorId, row, replaced, rescheduled) =>
          this.noteScheduled(actorId, row, replaced, rescheduled),
        onCancelled: (actorId, row) => this.noteCancelled(actorId, row),
      },
    );

    const segment: SegmentImpl<S> = {
      id: newSegmentId(),
      actorId: request.target,
      chainId,
      callId: request.callId,
      parentCallId: request.parentCallId,
      generation: inst.generation,
      instance: inst,
      context,
      binding: null,
      resolveReply,
      settled: false,
      cancelReason: null,
      pendingOutbound: new Set(),
      reminder: request.reminder ?? null,
      consumed: false,
      consumptionVersion: null,
      committedAny: false,
      isCancelled: () => this.chains.get(chainId)?.cancelled ?? false,
    };
    chain?.segments.add(segment);
    if (segment.reminder) {
      this.reminderSegments.set(request.callId, segment);
      context.bindReminder({
        reminderId: segment.reminder.reminderId,
        epoch: segment.reminder.epoch,
        dueAt: segment.reminder.dueAt,
        payload: request.payload,
      });
    }

    void this.driveSegment(segment, request, inst);
    return await replyPromise;
  }

  private async driveSegment(
    segment: SegmentImpl<S>,
    request: ActorRequest,
    inst: Instance<S>,
  ): Promise<void> {
    const handler = this.opts.handlers[request.target];
    if (!handler) {
      this.finishWithError(
        segment,
        new ActorRuntimeError(
          `No handler registered for actor "${request.target}".`,
        ),
      );
      this.afterSettle(segment);
      return;
    }

    try {
      const decision = inst.scheduler.wouldQueue(segment, (s, susp) =>
        this.isDescendantOf(s, susp),
      );
      if (decision.queues) {
        this.emit({
          type: 'call-queued',
          actorId: segment.actorId,
          chainId: segment.chainId,
          callId: segment.callId,
          reentrant: decision.reentrant,
        });
      }
      const queuedBefore = inst.scheduler.debugState().queued.length;
      const turn = await inst.scheduler.acquire(segment, (s, susp) =>
        this.isDescendantOf(s, susp),
      );
      if (segment.isCancelled()) {
        inst.scheduler.release((s, susp) => this.isDescendantOf(s, susp));
        throw new CancelledError(segment.cancelReason ?? 'chain cancelled');
      }
      this.startTurn(segment, turn, queuedBefore);

      const result = await handler(request.payload, segment.context);

      await this.commitTurn(segment, /*final*/ true);
      this.settleOk(segment, result);
    } catch (err) {
      this.handleSegmentError(segment, err);
    } finally {
      this.afterSettle(segment);
    }
  }

  // ----------------------------------------------------------- turn flow

  private startTurn(
    segment: SegmentImpl<S>,
    turn: Turn,
    queuedBefore: number,
  ): void {
    const inst = segment.instance;
    const binding: TurnBinding<S> = {
      turn,
      working: structuredClone(inst.state),
      dirty: false,
      live: true,
      reminders: null,
    };
    segment.binding = binding;
    segment.context.bindTurn(binding);
    this.emit({
      type: 'turn-start',
      actorId: segment.actorId,
      chainId: segment.chainId,
      callId: segment.callId,
      turnSeq: turn.seq,
      generation: inst.generation,
      queuedBefore,
    });
  }

  /**
   * Commit the working copy of the current turn back into the instance and,
   * when dirty, persist it through the injected store. Committed turns are
   * durable boundaries: later failures never undo them.
   *
   * Reminder rows staged in this turn and the consumption marker of the
   * occurrence this segment executes are folded into the SAME store write as
   * the state, so the business commit and the reminder settlement land
   * together or not at all.
   */
  private async commitTurn(
    segment: SegmentImpl<S>,
    final: boolean,
  ): Promise<void> {
    const binding = segment.binding;
    const inst = segment.instance;
    if (!binding || !binding.live) {
      throw new ActorRuntimeError('internal: commit on an ended turn');
    }
    const turnSeq = binding.turn.seq;

    // 1. Assemble the reminder rows this commit should durably hold.
    const reminderWrite = this.prepareReminderCommit(segment, binding);
    const dirty = binding.dirty || reminderWrite !== null;

    let consumptionApplied = false;
    if (dirty) {
      const persisted = await this.persist(segment, binding.working, reminderWrite);
      if (persisted.version <= inst.version) {
        throw new StateConflictError(
          segment.actorId,
          inst.version,
          persisted.version,
        );
      }
      inst.state = persisted.state;
      inst.version = persisted.version;
      if (reminderWrite) {
        inst.reminders = new Map(
          reminderWrite.rowsForCommit.map((row) => [row.reminderId, cloneReminder(row)]),
        );
      }
      // 2. The marker landed only if it was folded in by the write above.
      consumptionApplied = reminderWrite?.markerApplied === true;
    } else {
      inst.state = binding.working;
    }
    binding.live = false;
    segment.binding = null;
    segment.context.bindTurn(null);
    if (dirty) segment.committedAny = true;

    this.emit({
      type: 'turn-committed',
      actorId: segment.actorId,
      turnSeq,
      generation: inst.generation,
      version: inst.version,
      chainId: segment.chainId,
      callId: segment.callId,
      dirty,
    });

    if (consumptionApplied) this.settleConsumption(segment, inst.version);
    if (reminderWrite) {
      // New/changed rows are now durable: re-arm the timer against them.
      this.reminderTimerDirty = true;
      this.scheduleReminderTick();
    }
    inst.scheduler.release((s, susp) => this.isDescendantOf(s, susp));
    if (final) this.scheduleIdleCheck(segment.actorId);
  }

  /**
   * Compute the reminder-table replacement set for this commit, or `null` when
   * the turn neither staged reminder changes nor needs to land a consumption
   * marker. Pure with respect to the store: it only reads the live binding.
   */
  private prepareReminderCommit(
    segment: SegmentImpl<S>,
    binding: TurnBinding<S>,
  ): {
    rowsForCommit: ReminderRecord[];
    markerApplied: boolean;
  } | null {
    const needsMarker =
      segment.reminder !== null && !segment.consumed;
    if (binding.reminders === null && !needsMarker) return null;
    if (!this.reminderStore) {
      // Staging without a reminder store would silently drop rows.
      if (binding.reminders !== null) {
        throw new ReminderError(
          'Reminder rows were staged but the injected store is not a ReminderStore.',
        );
      }
      return null;
    }

    const inst = segment.instance;
    const map = binding.reminders
      ? new Map(binding.reminders)
      : new Map(
          [...inst.reminders.values()].map((row) => [row.reminderId, cloneReminder(row)]),
        );

    let markerApplied = false;
    if (needsMarker && segment.reminder) {
      const outcome = applyConsumptionMarker(
        remindersToRows(map),
        segment.reminder,
        this.clock(),
        segment.callId,
      );
      if (outcome.applied) {
        for (const row of outcome.rows) map.set(row.reminderId, row);
        markerApplied = true;
      }
      // Otherwise the handler replaced/cancelled its own occurrence this turn
      // (or it was already settled): no marker is due, and the run result will
      // be reported as `already-settled` rather than `consumed`.
    }
    return { rowsForCommit: remindersToRows(map), markerApplied };
  }

  /**
   * Persist one committed turn. Uses the atomic state+reminders write when the
   * commit carries reminder rows, and the plain versioned save otherwise.
   */
  private async persist(
    segment: SegmentImpl<S>,
    state: S,
    reminderWrite: { rowsForCommit: ReminderRecord[] } | null,
  ): Promise<PersistedState<S>> {
    if (reminderWrite && this.reminderStore) {
      return await this.reminderStore.saveWithReminders({
        actorId: segment.actorId,
        state,
        expectedVersion: segment.instance.version,
        reminders: reminderWrite.rowsForCommit,
      });
    }
    return await this.opts.store.save(
      segment.actorId,
      state,
      segment.instance.version,
    );
  }

  /** Mark the occurrence consumed and emit the settlement event. */
  private settleConsumption(segment: SegmentImpl<S>, version: number): void {
    const trigger = segment.reminder;
    if (!trigger || segment.consumed) return;
    segment.consumed = true;
    segment.consumptionVersion = version;
    this.remindersSettled.add(reminderKey(trigger.actorId, trigger.reminderId, trigger.epoch));
    this.emit({
      type: 'reminder-consumed',
      actorId: trigger.actorId,
      reminderId: trigger.reminderId,
      epoch: trigger.epoch,
      version,
      generation: segment.instance.generation,
    });
  }

  /**
   * ctx.call path: register suspension, commit the turn, send the outbound
   * request through the transport gate, then on reply re-acquire a brand new
   * turn before the handler's await resolves.
   */
  private async dispatchOutbound(
    segment: SegmentImpl<S>,
    target: ActorId,
    payload: unknown,
  ): Promise<unknown> {
    const inst = segment.instance;
    const binding = segment.binding;
    if (!binding || !binding.live) {
      throw new ActorRuntimeError('internal: outbound call outside a live turn');
    }
    const outboundCallId = newCallId();
    this.callNodes.set(outboundCallId, {
      callId: outboundCallId,
      chainId: segment.chainId,
      parentCallId: segment.callId,
      target,
      aborted: false,
    });
    segment.pendingOutbound.add(outboundCallId);

    // 1. Suspension first, then commit: when the lock is released the
    //    reentry policy is already in effect.
    const suspendedTurnSeq = binding.turn.seq;
    inst.scheduler.suspend(segment, outboundCallId);
    await this.commitTurn(segment, /*final*/ false);
    inst.scheduler.flush((s, susp) => this.isDescendantOf(s, susp));
    this.emit({
      type: 'segment-suspended',
      actorId: segment.actorId,
      turnSeq: suspendedTurnSeq,
      chainId: segment.chainId,
      callId: segment.callId,
      downstreamCallId: outboundCallId,
      target,
    });

    const request: ActorRequest = {
      chainId: segment.chainId,
      callId: outboundCallId,
      parentCallId: segment.callId,
      target,
      payload,
      senderGeneration: inst.generation,
    };

    // 2. Controllable gate: cancellation may settle it before the transport.
    let resolveGate!: (reply: ActorReply) => void;
    let rejectGate!: (error: Error) => void;
    const gatePromise = new Promise<ActorReply>((resolve, reject) => {
      resolveGate = resolve;
      rejectGate = reject;
    });
    const gate: OutboundGate = {
      segment,
      settled: false,
      promise: gatePromise,
      resolve: resolveGate,
      reject: rejectGate,
    };
    this.outboundGates.set(outboundCallId, gate);

    void this.opts.transport
      .deliver(request)
      .then(
        (reply) => {
          if (gate.settled) {
            this.emit({
              type: 'reply-dropped-stale',
              callId: outboundCallId,
              reason: 'segment already ended (cancelled)',
            });
            return;
          }
          gate.settled = true;
          gate.resolve(reply);
        },
        (err: unknown) => {
          if (gate.settled) return;
          gate.settled = true;
          gate.resolve(
            this.errorReply(
              request,
              err instanceof Error ? err : new Error(String(err)),
            ),
          );
        },
      );

    let reply: ActorReply;
    try {
      reply = await gate.promise;
    } finally {
      this.outboundGates.delete(outboundCallId);
      segment.pendingOutbound.delete(outboundCallId);
    }

    // 3. Late reply after the segment already settled (defensive; gate covers
    //    the normal cancellation race).
    if (segment.settled) {
      this.emit({
        type: 'reply-dropped-stale',
        callId: outboundCallId,
        reason: 'segment already ended',
      });
      throw new StaleReplyError(
        `Reply for call ${outboundCallId} arrived after segment ${segment.id} ended.`,
      );
    }
    // Generation guard: the instance must still be the one that sent the call.
    if (
      segment.generation !== inst.generation ||
      !this.instances.has(segment.actorId)
    ) {
      this.emit({
        type: 'reply-dropped-stale',
        callId: outboundCallId,
        reason: 'actor generation changed (deactivate/reactivate)',
      });
      throw new StaleReplyError(
        `Reply for call ${outboundCallId} belongs to generation ${segment.generation}, ` +
          `current generation is ${inst.generation}.`,
      );
    }

    // 4. Re-acquire a NEW turn. Original holders resume ahead of foreign queues.
    const turn = await inst.scheduler.acquireResume(segment);
    if (segment.isCancelled()) {
      inst.scheduler.release((s, susp) => this.isDescendantOf(s, susp));
      throw new CancelledError(segment.cancelReason ?? 'chain cancelled');
    }
    this.startTurn(segment, turn, 0);
    this.emit({
      type: 'segment-resumed',
      actorId: segment.actorId,
      newTurnSeq: turn.seq,
      chainId: segment.chainId,
      callId: segment.callId,
      generation: inst.generation,
    });

    if (!reply.ok) throw this.toError(reply.error);
    return reply.value;
  }

  // ------------------------------------------------------------- errors

  private handleSegmentError(segment: SegmentImpl<S>, err: unknown): void {
    if (segment.settled) return;
    const error = err instanceof Error ? err : new Error(String(err));
    // A turn may still be held when the handler throws: invalidate it without
    // persisting the uncommitted working copy.
    const binding = segment.binding;
    if (binding?.live) {
      binding.live = false;
      segment.binding = null;
      segment.context.bindTurn(null);
      segment.instance.scheduler.release((s, susp) =>
        this.isDescendantOf(s, susp),
      );
    }
    if (error instanceof CancelledError && segment.cancelReason) {
      error.message = `Cancelled: ${segment.cancelReason}`;
    }
    this.finishWithError(segment, error);
  }

  private settleOk(segment: SegmentImpl<S>, value: unknown): void {
    if (segment.settled) return;
    segment.settled = true;
    const inst = segment.instance;
    const reply: ActorReply = {
      callId: segment.callId,
      chainId: segment.chainId,
      ok: true,
      value,
      generation: inst.generation,
      stateVersion: inst.version,
    };
    this.emit({
      type: 'reply-delivered',
      actorId: segment.actorId,
      callId: segment.callId,
      generation: inst.generation,
      stateVersion: inst.version,
      ok: true,
    });
    this.emit({
      type: 'segment-completed',
      actorId: segment.actorId,
      chainId: segment.chainId,
      callId: segment.callId,
      generation: inst.generation,
    });
    segment.resolveReply(reply);
  }

  private finishWithError(segment: SegmentImpl<S>, error: Error): void {
    if (segment.settled) return;
    segment.settled = true;
    const inst = segment.instance;
    const reply: ActorReply = {
      callId: segment.callId,
      chainId: segment.chainId,
      ok: false,
      error: { name: error.name, message: error.message },
      generation: inst.generation,
      stateVersion: inst.version,
    };
    this.emit({
      type: 'reply-delivered',
      actorId: segment.actorId,
      callId: segment.callId,
      generation: inst.generation,
      stateVersion: inst.version,
      ok: false,
    });
    this.emit({
      type: 'segment-failed',
      actorId: segment.actorId,
      chainId: segment.chainId,
      callId: segment.callId,
      generation: inst.generation,
      errorName: error.name,
    });
    segment.resolveReply(reply);
  }

  private afterSettle(segment: SegmentImpl<S>): void {
    segment.context.close();
    this.chains.get(segment.chainId)?.segments.delete(segment);
    this.scheduleIdleCheck(segment.actorId);
  }

  // -------------------------------------------------------- activation

  private async activate(actorId: ActorId): Promise<Instance<S>> {
    const existing = this.instances.get(actorId);
    if (existing) return existing;

    const persisted = await this.opts.store.load(actorId);
    const reminders = new Map<ReminderId, ReminderRecord>();
    if (this.reminderStore) {
      for (const row of await this.reminderStore.loadReminders(actorId)) {
        reminders.set(row.reminderId, cloneReminder(row));
      }
    }
    // A concurrent activate may have won while we were loading; adopt it so the
    // actor still has a single serial scheduler and one generation.
    const live = this.instances.get(actorId);
    if (live) return live;

    const state: S = persisted
      ? persisted.state
      : this.opts.initialState(actorId);
    const version = persisted ? persisted.version : 0;
    const generation = this.nextGeneration(actorId);
    const inst: Instance<S> = {
      generation,
      state,
      version,
      scheduler: new ActorCellScheduler(actorId, generation),
      reminders,
    };
    this.instances.set(actorId, inst);
    this.emit({
      type: 'actor-activated',
      actorId,
      generation,
      version,
    });
    return inst;
  }

  private nextGeneration(actorId: ActorId): number {
    const next = (this.generationCounter.get(actorId) ?? 0) + 1;
    this.generationCounter.set(actorId, next);
    return next;
  }

  // ------------------------------------------------------------ ancestry

  /**
   * A segment may re-enter a suspended actor iff it runs on the same chain
   * AND its call is a descendant of the outbound call the holder awaits.
   */
  private isDescendantOf(
    segment: Segment,
    suspension: { chainId: ChainId; downstreamCallId: CallId },
  ): boolean {
    if (segment.chainId !== suspension.chainId) return false;
    let cursor: CallId | null = segment.parentCallId;
    const guard = new Set<CallId>();
    while (cursor !== null) {
      if (cursor === suspension.downstreamCallId) return true;
      if (guard.has(cursor)) return false;
      guard.add(cursor);
      const node = this.callNodes.get(cursor);
      if (!node) return false;
      cursor = node.parentCallId;
    }
    return false;
  }

  // ------------------------------------------------------------- helpers

  private scheduleIdleCheck(actorId: ActorId): void {
    const inst = this.instances.get(actorId);
    if (!inst || this.idleDelayMs <= 0) return;
    if (this.idleTimers.has(actorId)) return;
    const timer = setTimeout(() => {
      this.idleTimers.delete(actorId);
      const current = this.instances.get(actorId);
      if (current && current.scheduler.isIdle) {
        void this.deactivate(actorId).catch(() => undefined);
      }
    }, this.idleDelayMs);
    timer.unref?.();
    this.idleTimers.set(actorId, timer);
  }

  private errorReply(request: ActorRequest, error: Error): ActorReply {
    const inst = this.instances.get(request.target);
    return {
      callId: request.callId,
      chainId: request.chainId,
      ok: false,
      error: { name: error.name, message: error.message },
      generation: inst?.generation ?? -1,
      stateVersion: inst?.version ?? -1,
    };
  }

  private toError(replyError: ActorReply['error']): Error {
    if (!replyError) return new ActorRuntimeError('unknown remote failure');
    // Reconstruct the concrete runtime error class so `instanceof` keeps
    // working after the request/reply envelope crossing.
    const ctor = this.errorCtors[replyError.name];
    if (ctor) return ctor(replyError.message);
    const err = new Error(replyError.message);
    err.name = replyError.name;
    return err;
  }

  private readonly errorCtors: Record<string, (message: string) => Error> = {
    CancelledError: (m) => new CancelledError(m.replace(/^Cancelled:\s*/, '')),
    TurnEndedError: (m) => new TurnEndedError('-', -1, m),
    StaleReplyError: (m) => new StaleReplyError(m),
    StateConflictError: (m) => new StateConflictError('-', -1, -1, m),
    ActorBusyError: (m) => new ActorBusyError('-', m),
    ActorRuntimeError: (m) => new ActorRuntimeError(m),
    ReminderError: (m) => new ReminderError(m),
  };

  private emit(event: RuntimeEvent): void {
    try {
      this.opts.eventSink?.(event);
    } catch {
      // Event sinks must never break the runtime.
    }
  }
}

export type { PersistedState };
