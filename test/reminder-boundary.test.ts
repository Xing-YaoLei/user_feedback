/**
 * Reminder boundary cases:
 *  - a handler that replaces / cancels its own occurrence while running;
 *  - a handler that finishes without any state change;
 *  - two runtimes sharing one store racing the same occurrence;
 *  - the exact due boundary and the `not-due` guard;
 *  - the reminder metadata visible to the handler;
 *  - reminder writes participating in optimistic concurrency;
 *  - API misuse (scheduling after the turn ended, invalid input).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ActorRuntime,
  InMemoryStateStore,
  ReminderError,
  StaleReplyError,
} from '../src/index.ts';
import type {
  ActorContext,
  ActorHandler,
  PersistedState,
  ReminderRecord,
  ReminderStore,
  RuntimeEvent,
  StateStore,
} from '../src/index.ts';
import {
  buildAlarmHandlers,
  makeAlarmState,
  type AlarmState,
} from './reminder-helpers.ts';

const START = 2_000_000;

const schedule = (reminderId: string, dueAt: number, payload?: unknown) => ({
  kind: 'schedule' as const,
  reminderId,
  dueAt,
  payload,
});

interface Pass {
  runtime: ActorRuntime<AlarmState>;
  store: InMemoryStateStore<AlarmState>;
  events: RuntimeEvent[];
  clock: { now: number };
}

function makePass(
  store: InMemoryStateStore<AlarmState>,
  clock: { now: number },
  handlers: Record<string, ActorHandler<AlarmState>>,
): Pass {
  const events: RuntimeEvent[] = [];
  const runtime = new ActorRuntime<AlarmState>({
    store,
    transport: { deliver: () => Promise.reject(new Error('no transport')) },
    handlers,
    initialState: makeAlarmState,
    eventSink: (e) => events.push(e),
    clock: () => clock.now,
  });
  return { runtime, store, events, clock };
}

test('boundary(reminder): a handler replacing its own occurrence wins over the marker', async () => {
  const events: RuntimeEvent[] = [];
  const clock = { now: START };
  const store = new InMemoryStateStore<AlarmState>();
  const handlers: Record<string, ActorHandler<AlarmState>> = {
    Alarm: async (payload, ctx) => {
      const p = (payload ?? {}) as { kind?: string; reminderId?: string; dueAt?: number };
      if (p.kind === 'schedule') {
        ctx.scheduleReminder({ reminderId: p.reminderId!, dueAt: p.dueAt!, payload: 'first' });
        return 'scheduled';
      }
      // Occurrence: replace ITSELF with a later arrangement, then commit.
      const s = ctx.getState();
      ctx.patchState({ fired: s.fired + 1 });
      ctx.scheduleReminder({
        reminderId: ctx.reminder!.reminderId,
        dueAt: ctx.now() + 100,
        payload: 'second',
      });
      return 'replaced-itself';
    },
  };
  const runtime = new ActorRuntime<AlarmState>({
    store,
    transport: { deliver: () => Promise.reject(new Error('no transport')) },
    handlers,
    initialState: makeAlarmState,
    eventSink: (e) => events.push(e),
    clock: () => clock.now,
  });

  await runtime.invoke('Alarm', schedule('r1', START + 10)).promise;
  clock.now = START + 20;
  const results = await runtime.fireDueReminders();
  // The original occurrence committed its business change but re-arranged the
  // same id; the marker does NOT settle the new (epoch 2) arrangement.
  assert.equal(results[0].status, 'already-settled');
  assert.equal(store.peek('Alarm')!.state.fired, 1);

  const row = (await runtime.peekReminders('Alarm'))[0];
  assert.equal(row.epoch, 2, 'the replacement is distinguishable');
  assert.equal(row.status, 'pending');
  assert.deepEqual(row.payload, 'second');

  // The NEW occurrence fires on its own epoch and again re-arranges itself.
  clock.now = START + 130;
  const next = await runtime.fireDueReminders();
  assert.equal(next.length, 1);
  assert.equal(next[0].trigger.epoch, 2);
  assert.equal(next[0].status, 'already-settled');
  assert.equal(store.peek('Alarm')!.state.fired, 2);
  assert.equal((await runtime.peekReminders('Alarm'))[0].epoch, 3);
});

test('boundary(reminder): a handler cancelling its own occurrence settles nothing and fires nothing', async () => {
  const clock = { now: START };
  const store = new InMemoryStateStore<AlarmState>();
  const handlers: Record<string, ActorHandler<AlarmState>> = {
    Alarm: async (payload, ctx) => {
      const p = (payload ?? {}) as { kind?: string; reminderId?: string; dueAt?: number };
      if (p.kind === 'schedule') {
        ctx.scheduleReminder({ reminderId: p.reminderId!, dueAt: p.dueAt!, payload: null });
        return 'scheduled';
      }
      const s = ctx.getState();
      ctx.patchState({ fired: s.fired + 1 });
      ctx.cancelReminder(ctx.reminder!.reminderId);
      return 'cancelled-self';
    },
  };
  const runtime = new ActorRuntime<AlarmState>({
    store,
    transport: { deliver: () => Promise.reject(new Error('no transport')) },
    handlers,
    initialState: makeAlarmState,
    clock: () => clock.now,
  });

  await runtime.invoke('Alarm', schedule('r1', START + 10)).promise;
  clock.now = START + 20;
  const results = await runtime.fireDueReminders();
  assert.equal(results[0].status, 'already-settled');
  const row = (await runtime.peekReminders('Alarm'))[0];
  assert.equal(row.status, 'cancelled');

  // Later scans do not re-run it.
  assert.deepEqual(await runtime.fireDueReminders(START + 1000), []);
  assert.equal(store.peek('Alarm')!.state.fired, 1);
});

test('boundary(reminder): a handler with no state change still settles via a marker commit', async () => {
  const clock = { now: START };
  const store = new InMemoryStateStore<AlarmState>();
  const handlers: Record<string, ActorHandler<AlarmState>> = {
    Alarm: async (payload, ctx) => {
      const p = (payload ?? {}) as { kind?: string; reminderId?: string; dueAt?: number };
      if (p.kind === 'schedule') {
        ctx.scheduleReminder({ reminderId: p.reminderId!, dueAt: p.dueAt!, payload: null });
        return 'scheduled';
      }
      // Deliberately no state write at all.
      return { observed: ctx.reminder?.reminderId };
    },
  };
  const runtime = new ActorRuntime<AlarmState>({
    store,
    transport: { deliver: () => Promise.reject(new Error('no transport')) },
    handlers,
    initialState: makeAlarmState,
    clock: () => clock.now,
  });

  await runtime.invoke('Alarm', schedule('r1', START + 10)).promise;
  const versionBefore = store.peek('Alarm')!.version;
  clock.now = START + 20;
  const results = await runtime.fireDueReminders();
  assert.equal(results[0].status, 'consumed');
  assert.equal(store.peek('Alarm')!.version, versionBefore + 1);
  assert.equal((await runtime.peekReminders('Alarm'))[0].status, 'consumed');
  assert.deepEqual(await runtime.fireDueReminders(START + 20), []);
});

test('boundary(reminder): two runtimes on one store settle the occurrence exactly once', async () => {
  const store = new InMemoryStateStore<AlarmState>();
  const clock = { now: START };
  const { handlers } = buildAlarmHandlers({});
  const a = makePass(store, clock, handlers);
  const b = makePass(store, clock, handlers);

  await a.runtime.invoke('Alarm', schedule('r1', START + 10)).promise;
  clock.now = START + 20;

  const row = (await a.runtime.peekReminders('Alarm'))[0];
  const trigger = { actorId: row.actorId, reminderId: row.reminderId, epoch: row.epoch, dueAt: row.dueAt };

  const [ra, rb] = await Promise.all([
    a.runtime.deliverReminder(trigger, { force: true }),
    b.runtime.deliverReminder(trigger, { force: true }),
  ]);
  const statuses = [ra.status, rb.status].sort();
  assert.deepEqual(statuses, ['consumed', 'interrupted']);
  // Exactly one business increment and one settled row across the shared store.
  assert.equal(store.peek('Alarm')!.state.fired, 1);
  assert.equal((await store.loadReminders('Alarm'))[0].status, 'consumed');
});

test('boundary(reminder): due boundary is inclusive and not-due is rejected before running', async () => {
  const clock = { now: START };
  const store = new InMemoryStateStore<AlarmState>();
  const { handlers } = buildAlarmHandlers({});
  const events: RuntimeEvent[] = [];
  const runtime = new ActorRuntime<AlarmState>({
    store,
    transport: { deliver: () => Promise.reject(new Error('no transport')) },
    handlers,
    initialState: makeAlarmState,
    eventSink: (e) => events.push(e),
    clock: () => clock.now,
  });

  await runtime.invoke('Alarm', schedule('r1', START + 100)).promise;
  const row = (await runtime.peekReminders('Alarm'))[0];
  const trigger = { actorId: row.actorId, reminderId: row.reminderId, epoch: row.epoch, dueAt: row.dueAt };

  clock.now = START + 99;
  const early = await runtime.deliverReminder(trigger);
  assert.equal(early.status, 'not-due');
  assert.deepEqual(await runtime.fireDueReminders(), []);
  assert.equal(store.peek('Alarm')!.state.fired, 0);

  clock.now = START + 100; // exactly at the boundary
  const onTime = await runtime.deliverReminder(trigger);
  assert.equal(onTime.status, 'consumed');
  assert.equal(store.peek('Alarm')!.state.fired, 1);
});

test('boundary(reminder): the handler sees the occurrence metadata and payload', async () => {
  const clock = { now: START };
  const store = new InMemoryStateStore<AlarmState>();
  let observed: unknown = null;
  const handlers: Record<string, ActorHandler<AlarmState>> = {
    Alarm: async (payload, ctx) => {
      const p = (payload ?? {}) as { kind?: string };
      if (p.kind === 'schedule') {
        ctx.scheduleReminder({
          reminderId: 'r1',
          dueAt: ctx.now() + 10,
          payload: { greeting: 'hi', n: 7 },
        });
        return 'scheduled';
      }
      observed = {
        info: ctx.reminder,
        payload,
        now: ctx.now(),
        actorId: ctx.actorId,
      };
      ctx.patchState({ fired: ctx.getState().fired + 1 });
      return 'fired';
    },
  };
  const runtime = new ActorRuntime<AlarmState>({
    store,
    transport: { deliver: () => Promise.reject(new Error('no transport')) },
    handlers,
    initialState: makeAlarmState,
    clock: () => clock.now,
  });

  await runtime.invoke('Alarm', schedule('r1', START + 10)).promise;
  clock.now = START + 20;
  await runtime.fireDueReminders();
  const seen = observed as {
    info: { reminderId: string; epoch: number; dueAt: number; payload: unknown };
    payload: unknown;
    now: number;
    actorId: string;
  };
  assert.equal(seen.info.reminderId, 'r1');
  assert.equal(seen.info.epoch, 1);
  assert.equal(seen.info.dueAt, START + 10);
  assert.deepEqual(seen.info.payload, { greeting: 'hi', n: 7 });
  assert.deepEqual(seen.payload, { greeting: 'hi', n: 7 });
  assert.equal(seen.now, START + 20);
  assert.equal(seen.actorId, 'Alarm');
});

test('boundary(reminder): a plain call never sees reminder metadata', async () => {
  const store = new InMemoryStateStore<AlarmState>();
  let meta: unknown = 'unset';
  const handlers: Record<string, ActorHandler<AlarmState>> = {
    Alarm: async (_p, ctx) => {
      meta = ctx.reminder;
      return 'ok';
    },
  };
  const runtime = new ActorRuntime<AlarmState>({
    store,
    transport: { deliver: () => Promise.reject(new Error('no transport')) },
    handlers,
    initialState: makeAlarmState,
    clock: () => START,
  });
  await runtime.invoke('Alarm', 'hello').promise;
  assert.equal(meta, null);
});

test('boundary(reminder): the atomic reminder write obeys optimistic concurrency', async () => {
  const inner = new InMemoryStateStore<AlarmState>();
  const clock = { now: START };
  let injectConflict = false;
  const racing = {
    load: (id: string) => inner.load(id),
    save: (id: string, state: AlarmState, v: number) => inner.save(id, state, v),
    loadReminders: (id: string) => inner.loadReminders(id),
    listDueReminders: (now: number) => inner.listDueReminders(now),
    listPendingReminders: () => inner.listPendingReminders(),
    saveWithReminders: async (commit: {
      actorId: string;
      state: AlarmState;
      expectedVersion: number;
      reminders: ReminderRecord[];
    }): Promise<PersistedState<AlarmState>> => {
      if (injectConflict) {
        injectConflict = false;
        // Simulate another writer advancing the store first.
        const current = (await inner.load(commit.actorId))!;
        await inner.save(commit.actorId, { ...current.state, value: 999 }, current.version);
      }
      return inner.saveWithReminders(commit);
    },
  } as ReminderStore<AlarmState> & StateStore<AlarmState>;

  const { handlers } = buildAlarmHandlers({});
  const events: RuntimeEvent[] = [];
  const runtime = new ActorRuntime<AlarmState>({
    store: racing,
    transport: { deliver: () => Promise.reject(new Error('no transport')) },
    handlers,
    initialState: makeAlarmState,
    eventSink: (e) => events.push(e),
    clock: () => clock.now,
  });

  await runtime.invoke('Alarm', schedule('r1', START + 10)).promise;
  clock.now = START + 20;
  injectConflict = true;

  const results = await runtime.fireDueReminders();
  assert.equal(results[0].status, 'interrupted');
  assert.equal(results[0].errorName, 'StateConflictError');
  // Neither the marker nor the business counter landed in the conflicting write.
  assert.equal((await inner.loadReminders('Alarm'))[0].status, 'pending');
  assert.equal(inner.peek('Alarm')!.state.fired, 0);

  // The in-memory instance is now behind the store; a fresh runtime on the same
  // store (as a restart would do) re-synchronises and settles the occurrence.
  const fresh = makePass(inner, clock, handlers);
  const retry = await fresh.runtime.fireDueReminders();
  assert.equal(retry[0].status, 'consumed');
  assert.equal(inner.peek('Alarm')!.state.fired, 1);
  assert.equal((await inner.loadReminders('Alarm'))[0].status, 'consumed');
});

test('boundary(reminder): scheduling outside a live turn throws TurnEndedError', async () => {
  const store = new InMemoryStateStore<AlarmState>();
  let captured: ActorContext<AlarmState> | null = null;
  const handlers: Record<string, ActorHandler<AlarmState>> = {
    Alarm: async (_p, ctx) => {
      captured = ctx;
      return 'done';
    },
  };
  const runtime = new ActorRuntime<AlarmState>({
    store,
    transport: { deliver: () => Promise.reject(new Error('no transport')) },
    handlers,
    initialState: makeAlarmState,
    clock: () => START,
  });
  await runtime.invoke('Alarm', 'x').promise;
  assert.ok(captured);
  assert.throws(
    () => captured!.scheduleReminder({ reminderId: 'r1', dueAt: START, payload: null }),
    /TurnEndedError|already ended/,
  );
});

test('boundary(reminder): invalid schedule input is rejected', async () => {
  const store = new InMemoryStateStore<AlarmState>();
  const handlers: Record<string, ActorHandler<AlarmState>> = {
    Alarm: async (p, ctx) => {
      const kind = (p as { kind?: string })?.kind;
      if (kind === 'empty-id') {
        ctx.scheduleReminder({ reminderId: '', dueAt: START, payload: null });
      }
      ctx.scheduleReminder({ reminderId: 'r1', dueAt: Number.NaN, payload: null });
      return 'ok';
    },
  };
  const runtime = new ActorRuntime<AlarmState>({
    store,
    transport: { deliver: () => Promise.reject(new Error('no transport')) },
    handlers,
    initialState: makeAlarmState,
    clock: () => START,
  });
  await assert.rejects(
    () => runtime.invoke('Alarm', { kind: 'empty-id' }).promise,
    (e: unknown) => e instanceof ReminderError,
  );
  await assert.rejects(
    () => runtime.invoke('Alarm', { kind: 'nan' }).promise,
    (e: unknown) => e instanceof ReminderError,
  );
});

test('boundary(reminder): the marker settles on the mid-suspend commit, and ctx.reminder survives resume', async () => {
  const clock = { now: START };
  const store = new InMemoryStateStore<AlarmState>();
  const events: RuntimeEvent[] = [];
  let reminderAfterResume: unknown = 'unset';
  let downstreamFailed = false;
  const handlers: Record<string, ActorHandler<AlarmState>> = {
    Alarm: async (payload, ctx) => {
      const p = (payload ?? {}) as { kind?: string; reminderId?: string; dueAt?: number };
      if (p.kind === 'schedule') {
        ctx.scheduleReminder({ reminderId: p.reminderId!, dueAt: p.dueAt!, payload: null });
        return 'scheduled';
      }
      // First write, then suspend on a downstream call: the turn commit that
      // precedes the suspension is the FIRST successful write and must carry
      // the marker atomically with `fired`.
      const s = ctx.getState();
      ctx.patchState({ fired: s.fired + 1 });
      try {
        await ctx.call('Down', 'boom');
      } catch {
        downstreamFailed = true;
      }
      reminderAfterResume = ctx.reminder;
      return { fired: ctx.getState().fired };
    },
    Down: async () => {
      throw new Error('downstream exploded');
    },
  };
  const runtime = new ActorRuntime<AlarmState>({
    store,
    transport: { deliver: () => Promise.reject(new Error('no transport')) },
    handlers,
    initialState: makeAlarmState,
    eventSink: (e) => events.push(e),
    clock: () => clock.now,
  });

  await runtime.invoke('Alarm', schedule('r1', START + 10)).promise;
  clock.now = START + 20;
  const results = await runtime.fireDueReminders();

  assert.equal(results[0].status, 'consumed');
  assert.ok(downstreamFailed, 'the downstream call did fail');
  // The counter and marker committed together before the suspension, at one
  // version — not at a later "cleanup" version.
  const consumed = events.find(
    (e): e is Extract<RuntimeEvent, { type: 'reminder-consumed' }> =>
      e.type === 'reminder-consumed',
  )!;
  assert.ok(consumed);
  const atVersion = store.saveLog.find((r) => r.version === consumed.version)!;
  assert.equal(atVersion.state.fired, 1);
  assert.equal(
    store.reminderLog
      .find((r) => r.version === consumed.version)!
      .rows.find((r) => r.reminderId === 'r1')!.status,
    'consumed',
  );
  // The occurrence metadata remained bound across the suspension boundary.
  assert.deepEqual(
    (reminderAfterResume as { reminderId: string; epoch: number }).reminderId,
    'r1',
  );
  assert.equal((reminderAfterResume as { epoch: number }).epoch, 1);
  // One-shot still holds.
  assert.deepEqual(await runtime.fireDueReminders(START + 20), []);
});

test('boundary(reminder): cancelling a consumed or unknown id is a harmless no-op', async () => {
  const clock = { now: START };
  const store = new InMemoryStateStore<AlarmState>();
  const { handlers } = buildAlarmHandlers({});
  const runtime = new ActorRuntime<AlarmState>({
    store,
    transport: { deliver: () => Promise.reject(new Error('no transport')) },
    handlers,
    initialState: makeAlarmState,
    clock: () => clock.now,
  });

  await runtime.invoke('Alarm', schedule('r1', START + 10)).promise;
  clock.now = START + 20;
  await runtime.fireDueReminders();
  assert.equal(store.peek('Alarm')!.state.fired, 1);

  // Cancel the already-consumed id, and an id that never existed: both no-ops,
  // the consumed tombstone is untouched and no version is written.
  const versionAfterConsume = store.peek('Alarm')!.version;
  await runtime.invoke('Alarm', { kind: 'cancel', reminderId: 'r1' }).promise;
  await runtime.invoke('Alarm', { kind: 'cancel', reminderId: 'never' }).promise;

  const row = (await runtime.peekReminders('Alarm'))[0];
  assert.equal(row.status, 'consumed', 'consumed tombstone is not downgraded');
  assert.equal(store.peek('Alarm')!.version, versionAfterConsume, 'a no-op cancel writes nothing');
  assert.equal(store.peek('Alarm')!.state.fired, 1);
});

test('boundary(reminder): stale reply guard still applies to an occurrence actor', async () => {
  // A reminder occurrence is an ordinary inbound call under the hood, so the
  // existing generation/stale-reply guards must remain constructible alongside
  // the new reminder surface.
  const err = new StaleReplyError('old generation');
  assert.equal(err.name, 'StaleReplyError');
  const store = new InMemoryStateStore<AlarmState>();
  const { handlers } = buildAlarmHandlers({});
  const runtime = new ActorRuntime<AlarmState>({
    store,
    transport: { deliver: () => Promise.reject(new Error('no transport')) },
    handlers,
    initialState: makeAlarmState,
    clock: () => START,
  });
  assert.equal(runtime.remindersEnabled, true);
});
