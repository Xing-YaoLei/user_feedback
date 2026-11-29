/**
 * Shared scaffolding for the reminder suites: a logical "Alarm" actor whose
 * business counter and reminder lifecycle can be driven from the test.
 *
 * The handlers are deliberately real: the reminder occurrence handler mutates
 * durable state (bumping `fired`), can be gated before/after its first commit
 * and can be made to fail either before that commit (no marker must land) or
 * after it (marker must already have landed exactly once).
 */

import type {
  ActorContext,
  ActorHandler,
  ReminderRecord,
} from '../src/index.ts';

export interface AlarmState {
  actorId: string;
  /** Business counter incremented by every consumed occurrence. */
  fired: number;
  /** Arbitrary durable business data written by other calls. */
  value: number;
  log: string[];
}

export const makeAlarmState = (actorId: string): AlarmState => ({
  actorId,
  fired: 0,
  value: 0,
  log: [],
});

export interface Deferred {
  promise: Promise<void>;
  open(): void;
}

export const deferred = (): Deferred => {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
};

/**
 * Payloads understood by the Alarm handler:
 *  - `{ kind: 'schedule', reminderId, dueAt, payload?, cancel? }`
 *  - `{ kind: 'cancel', reminderId }`
 *  - `{ kind: 'bump', by }` — plain business mutation
 *  - `{}` / anything else — a reminder occurrence (runs with `ctx.reminder`).
 */
export interface AlarmPayload {
  kind?: 'schedule' | 'cancel' | 'bump' | 'occurrence';
  reminderId?: string;
  dueAt?: number;
  payload?: unknown;
  cancel?: boolean;
  by?: number;
}

export interface AlarmHooks {
  /** Runs at the very start of an occurrence, before any state access. */
  beforeOccurrence?: (ctx: ActorContext<AlarmState>) => Promise<void> | void;
  /** Runs after the occurrence committed its counter (would be post-commit). */
  afterOccurrenceCommit?: (ctx: ActorContext<AlarmState>) => Promise<void> | void;
  /** Throw before touching state (no commit / no marker may land). */
  failBeforeCommit?: boolean;
  /** Throw after the first (already committed) turn — marker must stay. */
  failAfterCommit?: boolean;
  /** Gate awaited in the occurrence BEFORE its first commit. */
  gateBeforeCommit?: Promise<void>;
}

export function buildAlarmHandlers(hooks: AlarmHooks = {}): {
  handlers: Record<string, ActorHandler<AlarmState>>;
} {
  const handlers: Record<string, ActorHandler<AlarmState>> = {
    Alarm: async (payload, ctx) => {
      const p = (payload ?? {}) as AlarmPayload;

      if (p.kind === 'schedule') {
        if (p.cancel) ctx.cancelReminder(p.reminderId!);
        ctx.scheduleReminder({
          reminderId: p.reminderId!,
          dueAt: p.dueAt!,
          payload: p.payload ?? { for: p.reminderId },
        });
        return { scheduled: p.reminderId, epoch: ctx.reminder?.epoch ?? null };
      }
      if (p.kind === 'cancel') {
        ctx.cancelReminder(p.reminderId!);
        return { cancelled: p.reminderId };
      }
      if (p.kind === 'bump') {
        ctx.patchState({ value: ctx.getState().value + (p.by ?? 1) });
        return { value: ctx.getState().value };
      }

      // --- reminder occurrence ---
      if (hooks.beforeOccurrence) await hooks.beforeOccurrence(ctx);
      if (hooks.failBeforeCommit) {
        throw new Error('occurrence failed before commit');
      }
      if (hooks.gateBeforeCommit) await hooks.gateBeforeCommit;

      // First successful state write of the occurrence: the consumption marker
      // rides this very commit.
      const s = ctx.getState();
      ctx.patchState({
        fired: s.fired + 1,
        log: [...s.log, `fired:${ctx.reminder?.reminderId ?? '?'}:e${ctx.reminder?.epoch ?? '?'}`],
      });

      if (hooks.afterOccurrenceCommit) await hooks.afterOccurrenceCommit(ctx);
      if (hooks.failAfterCommit) {
        // A downstream call forces the counter commit; then we fail. The
        // occurrence must ALREADY be settled exactly once.
        await ctx.call('Sink', 'ping');
        throw new Error('occurrence failed after commit');
      }
      return { fired: ctx.getState().fired };
    },

    Sink: async () => 'sink-ack',
  };
  return { handlers };
}

export const waitFor = (
  events: { type: string; [key: string]: unknown }[],
  predicate: (e: { type: string; [key: string]: unknown }) => boolean,
  timeoutMs = 3000,
): Promise<{ type: string; [key: string]: unknown }> =>
  new Promise((resolve, reject) => {
    const existing = events.find(predicate);
    if (existing) return resolve(existing);
    const deadline = setTimeout(() => {
      clearInterval(timer);
      reject(
        new Error(
          `waitFor timed out; have: ${events.map((e) => e.type).join(',')}`,
        ),
      );
    }, timeoutMs);
    const timer = setInterval(() => {
      const hit = events.find(predicate);
      if (hit) {
        clearTimeout(deadline);
        clearInterval(timer);
        resolve(hit);
      }
    }, 2);
  });

export const flush = (ms = 5): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

export const pendingRows = (rows: ReminderRecord[]): ReminderRecord[] =>
  rows.filter((r) => r.status === 'pending');
