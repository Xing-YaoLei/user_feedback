import { CancelledError, ReminderError, TurnEndedError } from './errors.ts';
import type {
  ActorContext,
  ActorId,
  ChainId,
  ReminderId,
  ReminderInvocation,
  ReminderRecord,
  ReminderScheduleInput,
} from './types.ts';
import type { Turn } from './scheduler.ts';
import {
  cancelReminderRow,
  cloneReminder,
  scheduleReminderRow,
} from './reminders.ts';

/**
 * Internal view of a turn the context can bind to. The runtime swaps the
 * bound turn at every suspension/resumption boundary; state access is only
 * legal while the bound turn is still live.
 */
export interface TurnBinding<S> {
  turn: Turn;
  working: S;
  dirty: boolean;
  live: boolean;
  /**
   * Reminder rows staged by this turn, keyed by reminder id. `null` means the
   * turn made no reminder changes. Staged rows are folded into the SAME atomic
   * store write as `working`, so state and reminders never commit apart.
   */
  reminders: Map<ReminderId, ReminderRecord> | null;
}

export interface ContextHooks {
  /** Current runtime clock. */
  now: () => number;
  /** False when the injected store cannot commit reminders atomically. */
  remindersSupported: () => boolean;
  /** Durable (or already committed) reminder rows for this actor. */
  currentReminders: (actorId: ActorId) => ReminderRecord[];
  /** Runtime-side bookkeeping when a row is scheduled within a turn. */
  onScheduled: (
    actorId: ActorId,
    row: ReminderRecord,
    replaced: boolean,
    rescheduled: boolean,
  ) => void;
  /** Runtime-side bookkeeping when a pending row is cancelled within a turn. */
  onCancelled: (actorId: ActorId, row: ReminderRecord) => void;
}

/**
 * Handler-facing context. A single context instance follows one segment
 * across all of its turns; {@link bindTurn} re-attaches it after each
 * awaited actor call.
 */
export class ContextImpl<S> implements ActorContext<S> {
  private binding: TurnBinding<S> | null = null;
  readonly actorId: ActorId;
  readonly chainId: ChainId;
  readonly callId: string;
  readonly generation: number;
  private readonly checkCancelled: () => boolean;
  private readonly callOutbound: (
    target: ActorId,
    payload: unknown,
  ) => Promise<unknown>;
  private readonly hooks: ContextHooks;
  private reminderInfo: ReminderInvocation | null = null;

  constructor(
    actorId: ActorId,
    chainId: ChainId,
    callId: string,
    generation: number,
    checkCancelled: () => boolean,
    callOutbound: (target: ActorId, payload: unknown) => Promise<unknown>,
    hooks: ContextHooks,
  ) {
    this.actorId = actorId;
    this.chainId = chainId;
    this.callId = callId;
    this.generation = generation;
    this.checkCancelled = checkCancelled;
    this.callOutbound = callOutbound;
    this.hooks = hooks;
  }

  bindTurn(binding: TurnBinding<S> | null): void {
    this.binding = binding;
  }

  /** Attach the reminder occurrence this segment is executing, if any. */
  bindReminder(info: ReminderInvocation | null): void {
    this.reminderInfo = info;
  }

  /** Called when the segment finishes (success, failure or cancellation). */
  close(): void {
    this.binding = null;
  }

  get turnSeq(): number {
    return this.requireLive().turn.seq;
  }

  get reminder(): ReminderInvocation | null {
    return this.reminderInfo;
  }

  now(): number {
    return this.hooks.now();
  }

  get cancelled(): boolean {
    return this.checkCancelled();
  }

  throwIfCancelled(): void {
    if (this.checkCancelled()) {
      throw new CancelledError('chain cancelled');
    }
  }

  getState(): S {
    return this.requireLive().working;
  }

  setState(next: S): void {
    const b = this.requireLive();
    b.working = next;
    b.dirty = true;
  }

  patchState(patch: Partial<S>): void {
    const b = this.requireLive();
    b.working = { ...b.working, ...patch };
    b.dirty = true;
  }

  async call<T>(target: ActorId, payload: unknown): Promise<T> {
    // The runtime performs commit + suspend + resume around the transport hop.
    return (await this.callOutbound(target, payload)) as T;
  }

  /**
   * Stage a one-shot reminder (or replace an existing one) on the current turn.
   * Synchronous and deterministic: the epoch bump reads the actor's current row
   * table, which the runtime keeps preloaded, never an async store load.
   */
  scheduleReminder(input: ReminderScheduleInput): void {
    const b = this.requireLive();
    this.requireReminderSupport('schedule');
    if (!input || typeof input.reminderId !== 'string' || input.reminderId === '') {
      throw new ReminderError('scheduleReminder requires a non-empty reminderId.');
    }
    if (!Number.isFinite(input.dueAt)) {
      throw new ReminderError(
        `Reminder "${input.reminderId}" requires a finite dueAt timestamp.`,
      );
    }
    const map = this.mergedRows(b);
    const existing = map.get(input.reminderId) ?? null;
    const outcome = scheduleReminderRow(this.actorId, input, existing);
    map.set(input.reminderId, outcome.row);
    b.reminders = map;
    b.dirty = true;
    this.hooks.onScheduled(
      this.actorId,
      outcome.row,
      outcome.replaced,
      outcome.rescheduled,
    );
  }

  /** Cancel a still-pending reminder. No-op when it is absent or settled. */
  cancelReminder(reminderId: ReminderId): void {
    const b = this.requireLive();
    this.requireReminderSupport('cancel');
    const map = this.mergedRows(b);
    const existing = map.get(reminderId) ?? null;
    const { row, applied } = cancelReminderRow(existing, this.hooks.now(), this.callId);
    // Only stage a write when the cancellation actually changed something;
    // cancelling an absent/already-settled id must not create a reminder commit.
    if (!applied || !row) return;
    map.set(reminderId, row);
    b.reminders = map;
    b.dirty = true;
    this.hooks.onCancelled(this.actorId, row);
  }

  /** Merge durable rows with rows already staged by this turn. */
  private mergedRows(b: TurnBinding<S>): Map<ReminderId, ReminderRecord> {
    const map = b.reminders ?? new Map<ReminderId, ReminderRecord>();
    for (const row of this.hooks.currentReminders(this.actorId)) {
      if (!map.has(row.reminderId)) map.set(row.reminderId, cloneReminder(row));
    }
    return map;
  }

  private requireReminderSupport(op: string): void {
    if (!this.hooks.remindersSupported()) {
      throw new ReminderError(
        `Cannot ${op} reminder: the injected store does not implement ` +
          `loadReminders/saveWithReminders/listDueReminders (ReminderStore).`,
      );
    }
  }

  private requireLive(): TurnBinding<S> {
    if (this.binding === null || !this.binding.live) {
      const seq = this.binding ? this.binding.turn.seq : -1;
      throw new TurnEndedError(this.actorId, seq);
    }
    return this.binding;
  }
}
