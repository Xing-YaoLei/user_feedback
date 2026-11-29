/**
 * In-memory implementation of the persistence port.
 *
 * `save` is an optimistic compare-and-set on the version: it only succeeds
 * when the caller's expected version matches the stored one. Each successful
 * save produces a fresh, deep-cloned snapshot so callers can never mutate
 * persisted history by holding an old reference.
 *
 * Reminder rows live in a second table keyed by `(actorId, reminderId)`.
 * {@link saveWithReminders} writes the state row and the actor's reminder table
 * **atomically**: either both advance or neither does. That is what makes a
 * reminder's consumption marker land together with the handler's state write.
 * Reminder rows share the same optimistic version as the state row, so two
 * runtimes sharing this store can never both settle the same occurrence.
 */

import { StateConflictError } from '../errors.ts';
import type {
  ActorId,
  PersistedState,
  ReminderCommit,
  ReminderId,
  ReminderRecord,
  ReminderStore,
  StateStore,
} from '../types.ts';

export interface SaveRecord<S> {
  actorId: ActorId;
  version: number;
  state: S;
  at: number;
}

export class InMemoryStateStore<S> implements ReminderStore<S>, StateStore<S> {
  private readonly rows = new Map<ActorId, PersistedState<S>>();
  private readonly reminderRows = new Map<ActorId, Map<ReminderId, ReminderRecord>>();
  readonly saveLog: SaveRecord<S>[] = [];
  /** Append-only trace of reminder-table writes, for assertions. */
  readonly reminderLog: { actorId: ActorId; version: number; rows: ReminderRecord[] }[] = [];
  conflictCount = 0;

  async load(actorId: ActorId): Promise<PersistedState<S> | null> {
    const row = this.rows.get(actorId);
    return row ? structuredClone(row) : null;
  }

  async save(
    actorId: ActorId,
    state: S,
    expectedVersion: number,
  ): Promise<PersistedState<S>> {
    return await this.commit(actorId, state, expectedVersion, null);
  }

  async saveWithReminders(commit: ReminderCommit<S>): Promise<PersistedState<S>> {
    return await this.commit(
      commit.actorId,
      commit.state,
      commit.expectedVersion,
      commit.reminders,
    );
  }

  async loadReminders(actorId: ActorId): Promise<ReminderRecord[]> {
    const table = this.reminderRows.get(actorId);
    if (!table) return [];
    return [...table.values()]
      .map((row) => structuredClone(row))
      .sort((a, b) => a.reminderId.localeCompare(b.reminderId));
  }

  async listDueReminders(now: number): Promise<ReminderRecord[]> {
    return (await this.listPendingReminders()).filter((row) => row.dueAt <= now);
  }

  async listPendingReminders(): Promise<ReminderRecord[]> {
    const pending: ReminderRecord[] = [];
    for (const table of this.reminderRows.values()) {
      for (const row of table.values()) {
        if (row.status === 'pending') pending.push(structuredClone(row));
      }
    }
    return pending.sort(
      (a, b) =>
        a.dueAt - b.dueAt ||
        a.actorId.localeCompare(b.actorId) ||
        a.reminderId.localeCompare(b.reminderId),
    );
  }

  /** Test helper: read the current row without going through load(). */
  peek(actorId: ActorId): PersistedState<S> | null {
    const row = this.rows.get(actorId);
    return row ? structuredClone(row) : null;
  }

  /** Test helper: one reminder row (or null) without sorting a whole table. */
  peekReminder(actorId: ActorId, reminderId: ReminderId): ReminderRecord | null {
    const row = this.reminderRows.get(actorId)?.get(reminderId);
    return row ? structuredClone(row) : null;
  }

  get savedActorCount(): number {
    return this.rows.size;
  }

  /**
   * Single write path. Version check happens before any mutation, and both
   * tables are updated before the first `await` point, so the pair of writes is
   * atomic with respect to every other operation on this store.
   */
  private async commit(
    actorId: ActorId,
    state: S,
    expectedVersion: number,
    reminders: ReminderRecord[] | null,
  ): Promise<PersistedState<S>> {
    const current = this.rows.get(actorId);
    const currentVersion = current ? current.version : 0;
    if (currentVersion !== expectedVersion) {
      this.conflictCount += 1;
      throw new StateConflictError(actorId, expectedVersion, currentVersion);
    }
    const next: PersistedState<S> = {
      version: currentVersion + 1,
      state: structuredClone(state),
    };
    this.rows.set(actorId, structuredClone(next));
    if (reminders) {
      const table = new Map<ReminderId, ReminderRecord>();
      for (const row of reminders) table.set(row.reminderId, structuredClone(row));
      this.reminderRows.set(actorId, table);
      this.reminderLog.push({
        actorId,
        version: next.version,
        rows: reminders.map((r) => structuredClone(r)),
      });
    }
    this.saveLog.push({
      actorId,
      version: next.version,
      state: structuredClone(state),
      at: this.saveLog.length,
    });
    return structuredClone(next);
  }
}
