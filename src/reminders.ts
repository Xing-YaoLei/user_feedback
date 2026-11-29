/**
 * Pure reminder-row helpers.
 *
 * A reminder row is the durable unit of a one-shot timer. The helpers here are
 * deliberately free of I/O and of the runtime's scheduler: the runtime stages
 * rows inside a turn and a {@link ReminderStore} commits them atomically with
 * the actor's state. Keeping the row algebra pure makes the epoch/one-shot
 * rules easy to reason about and to test.
 */

import type {
  ActorId,
  CallId,
  ReminderId,
  ReminderRecord,
  ReminderScheduleInput,
} from './types.ts';

export const cloneReminder = (row: ReminderRecord): ReminderRecord =>
  structuredClone(row);

/** Stable order for the persisted replacement set. */
export const remindersToRows = (
  map: Map<ReminderId, ReminderRecord>,
): ReminderRecord[] =>
  [...map.values()]
    .map(cloneReminder)
    .sort((a, b) => a.reminderId.localeCompare(b.reminderId));

export interface ScheduleOutcome {
  row: ReminderRecord;
  /** A previous row existed and was replaced. */
  replaced: boolean;
  /** The immediately preceding occurrence had already been consumed. */
  rescheduled: boolean;
}

/**
 * Build the row for a schedule/replace operation.
 *
 * The epoch always advances when a row already exists, so every arrangement of
 * the same reminder id is distinguishable. In particular re-scheduling an id
 * whose previous occurrence was consumed yields a strictly greater epoch, which
 * is what lets a late trigger for the old occurrence be rejected.
 */
export function scheduleReminderRow(
  actorId: ActorId,
  input: ReminderScheduleInput,
  existing: ReminderRecord | null,
): ScheduleOutcome {
  const epoch = existing ? existing.epoch + 1 : 1;
  return {
    row: {
      actorId,
      reminderId: input.reminderId,
      epoch,
      dueAt: input.dueAt,
      payload: structuredClone(input.payload),
      status: 'pending',
      settledAt: null,
      settledByCallId: null,
    },
    replaced: existing !== null,
    rescheduled: existing?.status === 'consumed',
  };
}

/**
 * Build the tombstone for a cancellation. Cancelling does not bump the epoch:
 * the occurrence is settled, not re-arranged. Already-settled rows are returned
 * unchanged (`applied: false`).
 */
export function cancelReminderRow(
  existing: ReminderRecord | null,
  at: number,
  callId: CallId,
): { row: ReminderRecord | null; applied: boolean } {
  if (!existing || existing.status !== 'pending') {
    return { row: existing, applied: false };
  }
  return {
    row: {
      ...cloneReminder(existing),
      status: 'cancelled',
      settledAt: at,
      settledByCallId: callId,
    },
    applied: true,
  };
}

export interface MarkerOutcome {
  rows: ReminderRecord[];
  /** The consumption marker really landed in this commit. */
  applied: boolean;
  /**
   * Why it did not land: `missing` (no row), `superseded` (the handler
   * replaced the occurrence in this same turn), or `settled`
   * (cancelled/consumed, including a superseded epoch).
   */
  reason: 'missing' | 'superseded' | 'settled' | null;
}

/**
 * Fold the consumption marker of one occurrence into the row set that is about
 * to be committed. The marker only lands if the occurrence is still the
 * current, pending arrangement — so a handler that replaced or cancelled its
 * own reminder in the same turn wins over the marker.
 */
export function applyConsumptionMarker(
  rows: ReminderRecord[],
  trigger: { reminderId: ReminderId; epoch: number },
  at: number,
  callId: CallId,
): MarkerOutcome {
  const index = rows.findIndex((r) => r.reminderId === trigger.reminderId);
  if (index < 0) {
    return { rows, applied: false, reason: 'missing' };
  }
  const current = rows[index];
  if (current.epoch !== trigger.epoch) {
    return {
      rows,
      applied: false,
      reason: current.status === 'consumed' ? 'settled' : 'superseded',
    };
  }
  if (current.status !== 'pending') {
    return { rows, applied: false, reason: 'settled' };
  }
  const next = [...rows];
  next[index] = {
    ...cloneReminder(current),
    status: 'consumed',
    settledAt: at,
    settledByCallId: callId,
  };
  return { rows: next, applied: true, reason: null };
}
