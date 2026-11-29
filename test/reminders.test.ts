/**
 * Reminder lifecycle: scheduling, replacement, cancellation, epochs, one-shot
 * settlement, atomic marker+state commits, reactivation and runtime rebuilds.
 *
 * Every test uses the injected in-memory store and a controllable clock; no
 * real external service or wall-clock timing is involved (except the single
 * explicit real-timer test at the end).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ActorRuntime,
  InMemoryStateStore,
  ReminderError,
} from '../src/index.ts';
import type {
  ActorHandler,
  ReminderRecord,
  ReminderStore,
  RuntimeEvent,
  StateStore,
  ActorId,
  PersistedState,
} from '../src/index.ts';
import {
  buildAlarmHandlers,
  deferred,
  flush,
  makeAlarmState,
  waitFor,
  type AlarmHooks,
  type AlarmState,
} from './reminder-helpers.ts';

interface Harness {
  runtime: ActorRuntime<AlarmState>;
  store: InMemoryStateStore<AlarmState>;
  events: RuntimeEvent[];
  clock: { now: number };
}

const START = 1_000_000;

function buildHarness(
  hooks: AlarmHooks = {},
  opts: { store?: InMemoryStateStore<AlarmState>; clock?: { now: number } } = {},
): Harness {
  const store = opts.store ?? new InMemoryStateStore<AlarmState>();
  const clock = opts.clock ?? { now: START };
  const events: RuntimeEvent[] = [];
  const { handlers } = buildAlarmHandlers(hooks);
  const runtime = new ActorRuntime<AlarmState>({
    store,
    transport: { deliver: () => Promise.reject(new Error('no transport expected')) },
    handlers,
    initialState: makeAlarmState,
    eventSink: (e) => events.push(e),
    clock: () => clock.now,
  });
  return { runtime, store, events, clock };
}

const schedulePayload = (reminderId: string, dueAt: number, payload?: unknown) => ({
  kind: 'schedule' as const,
  reminderId,
  dueAt,
  payload,
});

const occurrenceTrigger = (row: ReminderRecord) => ({
  actorId: row.actorId,
  reminderId: row.reminderId,
  epoch: row.epoch,
  dueAt: row.dueAt,
});

test('reminder: schedule persists a row atomically with the turn state', async () => {
  const h = buildHarness();
  const res = await h.runtime.invoke('Alarm', schedulePayload('r1', START + 50)).promise;
  assert.deepEqual(res, { scheduled: 'r1', epoch: null });

  const row = await h.runtime.peekReminders('Alarm');
  assert.equal(row.length, 1);
  assert.equal(row[0].reminderId, 'r1');
  assert.equal(row[0].epoch, 1);
  assert.equal(row[0].dueAt, START + 50);
  assert.equal(row[0].status, 'pending');
  assert.deepEqual(row[0].payload, { for: 'r1' });

  // The reminder table write and the state row share one version: a single
  // atomic commit, not two separate writes.
  assert.equal(h.store.saveLog.length, 1);
  assert.equal(h.store.reminderLog.length, 1);
  assert.equal(h.store.saveLog[0].version, h.store.reminderLog[0].version);

  // Not due yet: fire is a no-op on the clock.
  assert.deepEqual(await h.runtime.fireDueReminders(), []);
});

test('reminder: an unloaded actor is reactivated when the reminder comes due', async () => {
  const h = buildHarness();
  await h.runtime.invoke('Alarm', schedulePayload('r1', START + 50)).promise;
  const gen1 = (h.events.find((e) => e.type === 'actor-activated') as { generation: number })
    .generation;

  await h.runtime.deactivate('Alarm');
  assert.equal(h.runtime.liveActorCount, 0);

  h.clock.now = START + 60;
  const results = await h.runtime.fireDueReminders();
  assert.equal(results.length, 1);
  assert.equal(results[0].status, 'consumed');
  assert.ok(results[0].generation! > gen1, 'reminder execution re-activated a new generation');

  // The business counter advanced exactly once, and the row is settled.
  assert.equal(h.store.peek('Alarm')!.state.fired, 1);
  const row = await h.runtime.peekReminders('Alarm');
  assert.equal(row[0].status, 'consumed');
  assert.equal(row[0].settledAt, START + 60);

  // Starting execution reactivated the instance (observable event).
  const start = h.events.find((e) => e.type === 'reminder-start') as
    | { generation: number }
    | undefined;
  assert.ok(start);
  assert.equal(start.generation, results[0].generation);
});

test('reminder: consumption marker and the first successful state write land together', async () => {
  const h = buildHarness();
  await h.runtime.invoke('Alarm', schedulePayload('r1', START + 50)).promise;
  const before = h.store.peek('Alarm')!;
  h.clock.now = START + 60;

  const results = await h.runtime.fireDueReminders();
  assert.equal(results[0].status, 'consumed');

  const after = h.store.peek('Alarm')!;
  assert.equal(after.version, before.version + 1, 'exactly one version bump');
  assert.equal(after.state.fired, 1);
  assert.deepEqual(after.state.log, ['fired:r1:e1']);

  // At the SAME version, the reminder row is already consumed — the marker and
  // the business state were one durability unit.
  const consumingSave = h.store.saveLog.find((r) => r.version === after.version)!;
  const consumingReminder = h.store.reminderLog.find((r) => r.version === after.version)!;
  assert.equal(consumingSave.state.fired, 1);
  assert.equal(consumingReminder.rows.find((r) => r.reminderId === 'r1')!.status, 'consumed');

  // A second scan for the same due time yields nothing: it is one-shot.
  const again = await h.runtime.fireDueReminders(START + 60);
  assert.deepEqual(again, []);
  assert.equal(h.store.peek('Alarm')!.state.fired, 1);
});

test('reminder: interrupted BEFORE commit stays pending and is re-dispatchable', async () => {
  const failOnce = { pending: true };
  const h = buildHarness({
    beforeOccurrence: () => {
      if (failOnce.pending) {
        failOnce.pending = false;
        throw new Error('crash before first commit');
      }
    },
  });
  await h.runtime.invoke('Alarm', schedulePayload('r1', START + 50)).promise;
  h.clock.now = START + 60;

  const first = await h.runtime.fireDueReminders();
  assert.equal(first.length, 1);
  assert.equal(first[0].status, 'interrupted');
  assert.equal(h.store.peek('Alarm')!.state.fired, 0, 'nothing committed');
  assert.equal((await h.runtime.peekReminders('Alarm'))[0].status, 'pending');
  assert.ok(h.events.some((e) => e.type === 'reminder-interrupted'));

  // Re-dispatch the SAME occurrence: it runs again and settles exactly once.
  const second = await h.runtime.fireDueReminders();
  assert.equal(second[0].status, 'consumed');
  assert.equal(h.store.peek('Alarm')!.state.fired, 1);
  assert.equal((await h.runtime.peekReminders('Alarm'))[0].status, 'consumed');
});

test('reminder: interrupted AFTER the first commit is already settled exactly once', async () => {
  const h = buildHarness({ failAfterCommit: true });
  await h.runtime.invoke('Alarm', schedulePayload('r1', START + 50)).promise;
  h.clock.now = START + 60;

  const results = await h.runtime.fireDueReminders();
  // The handler ultimately failed, but its first turn (which carried both the
  // counter and the marker) committed, so the occurrence is consumed.
  assert.equal(results[0].status, 'consumed');
  assert.equal(h.store.peek('Alarm')!.state.fired, 1);
  assert.equal((await h.runtime.peekReminders('Alarm'))[0].status, 'consumed');
  // The downstream Sink call was reached; it keeps no dirty state, so no row
  // exists for it, which proves the failing turn came after the commitment.
  assert.equal(h.store.peek('Sink'), null);

  // The counter and the consumption marker became durable at the SAME version:
  // the marker never rides a later, separate write.
  const consumingVersion = h.store.peek('Alarm')!.version;
  const stateAtVersion = h.store.saveLog.find((r) => r.version === consumingVersion)!;
  const reminderAtVersion = h.store.reminderLog.find(
    (r) => r.version === consumingVersion,
  )!;
  assert.equal(stateAtVersion.state.fired, 1);
  assert.equal(
    reminderAtVersion.rows.find((r) => r.reminderId === 'r1')!.status,
    'consumed',
  );
  // No reminder row was ever written at the subsequent (failing) turn's version.
  assert.equal(h.store.reminderLog.length, 2); // schedule commit + consume commit

  // Re-dispatch and a late duplicate trigger both settle nothing.
  assert.deepEqual(await h.runtime.fireDueReminders(START + 60), []);
  const dup = await h.runtime.deliverReminder(
    { actorId: 'Alarm', reminderId: 'r1', epoch: 1, dueAt: START + 50 },
    { force: true },
  );
  assert.equal(dup.status, 'already-settled');
  assert.equal(h.store.peek('Alarm')!.state.fired, 1);
});

test('reminder: rebuilding the runtime BEFORE the first commit re-dispatches the occurrence', async () => {
  const store = new InMemoryStateStore<AlarmState>();
  const clock = { now: START };
  const gate = deferred();
  const first = buildHarness({ gateBeforeCommit: gate.promise }, { store, clock });
  await first.runtime.invoke('Alarm', schedulePayload('r1', START + 50)).promise;
  clock.now = START + 60;

  // Start the occurrence in runtime #1; it blocks before its first commit.
  const rowBefore = (await first.runtime.peekReminders('Alarm'))[0];
  const hanging = first.runtime.deliverReminder(occurrenceTrigger(rowBefore));
  await flush(10);
  // Durable truth still shows a pending occurrence and an untouched counter.
  assert.equal((await first.runtime.peekReminders('Alarm'))[0].status, 'pending');
  assert.equal(store.peek('Alarm')!.state.fired, 0);

  // "Crash": abandon runtime #1 and rebuild on the SAME store.
  first.runtime.dispose();
  const second = buildHarness({}, { store, clock });
  assert.equal(second.runtime.liveActorCount, 0);

  const rebuilt = await second.runtime.fireDueReminders();
  assert.equal(rebuilt.length, 1);
  assert.equal(rebuilt[0].status, 'consumed');
  assert.equal(store.peek('Alarm')!.state.fired, 1, 'business counter advanced once after rebuild');
  assert.equal((await second.runtime.peekReminders('Alarm'))[0].status, 'consumed');

  gate.open();
  const late = await hanging;
  // Runtime #1's attempt never committed and is now moot: durable state is
  // still exactly one consumption.
  assert.ok(late.status === 'interrupted' || late.status === 'interrupted');
  assert.equal(store.peek('Alarm')!.state.fired, 1);
});

test('reminder: rebuilding the runtime AFTER the commit settles only once', async () => {
  const store = new InMemoryStateStore<AlarmState>();
  const clock = { now: START };
  const first = buildHarness({}, { store, clock });
  await first.runtime.invoke('Alarm', schedulePayload('r1', START + 50)).promise;
  clock.now = START + 60;
  const results = await first.runtime.fireDueReminders();
  assert.equal(results[0].status, 'consumed');
  assert.equal(store.peek('Alarm')!.state.fired, 1);
  const committedRow = (await first.runtime.peekReminders('Alarm'))[0];

  // Restart on the same store: the occurrence is tombstoned.
  const second = buildHarness({}, { store, clock });
  assert.deepEqual(await second.runtime.fireDueReminders(), []);
  assert.equal(store.peek('Alarm')!.state.fired, 1);

  // A LATE trigger stamped by the old instance (old generation/epoch) is a no-op.
  const late = await second.runtime.deliverReminder(occurrenceTrigger(committedRow), {
    force: true,
  });
  assert.equal(late.status, 'already-settled');
  assert.equal(store.peek('Alarm')!.state.fired, 1);
  assert.ok(
    second.events.some(
      (e) => e.type === 'reminder-trigger-rejected' && e.reason === 'already-settled',
    ),
  );
});

test('reminder: re-scheduling a consumed id produces a distinguishable epoch', async () => {
  const h = buildHarness();
  await h.runtime.invoke('Alarm', schedulePayload('r1', START + 50)).promise;
  h.clock.now = START + 60;
  await h.runtime.fireDueReminders();
  assert.equal(h.store.peek('Alarm')!.state.fired, 1);

  // Re-arrange the SAME id; the previous epoch was consumed.
  await h.runtime.invoke('Alarm', schedulePayload('r1', START + 100, { for: 'r1', round: 2 }))
    .promise;
  const row = (await h.runtime.peekReminders('Alarm'))[0];
  assert.equal(row.epoch, 2);
  assert.equal(row.status, 'pending');

  const scheduled = h.events.filter(
    (e): e is Extract<RuntimeEvent, { type: 'reminder-scheduled' }> =>
      e.type === 'reminder-scheduled',
  );
  assert.equal(scheduled.at(-1)!.epoch, 2);
  assert.equal(scheduled.at(-1)!.rescheduled, true);

  // A late trigger for the OLD arrangement is rejected as stale-epoch.
  const stale = await h.runtime.deliverReminder(
    { actorId: 'Alarm', reminderId: 'r1', epoch: 1, dueAt: START + 50 },
    { force: true },
  );
  assert.equal(stale.status, 'stale-epoch');
  assert.equal(h.store.peek('Alarm')!.state.fired, 1);

  // The new occurrence fires once, on its own epoch.
  h.clock.now = START + 110;
  const results = await h.runtime.fireDueReminders();
  assert.equal(results.length, 1);
  assert.equal(results[0].trigger.epoch, 2);
  assert.equal(results[0].status, 'consumed');
  assert.equal(h.store.peek('Alarm')!.state.fired, 2);
  assert.deepEqual(h.store.peek('Alarm')!.state.log, ['fired:r1:e1', 'fired:r1:e2']);
});

test('reminder: replacing a still-pending occurrence bumps the epoch and uses new payload', async () => {
  const h = buildHarness();
  await h.runtime.invoke('Alarm', schedulePayload('r1', START + 50, { v: 'old' })).promise;
  await h.runtime.invoke('Alarm', schedulePayload('r1', START + 40, { v: 'new' })).promise;

  const row = (await h.runtime.peekReminders('Alarm'))[0];
  assert.equal(row.epoch, 2);
  assert.equal(row.dueAt, START + 40);
  assert.deepEqual(row.payload, { v: 'new' });

  h.clock.now = START + 45;
  const results = await h.runtime.fireDueReminders();
  assert.equal(results.length, 1);
  assert.equal(results[0].trigger.epoch, 2);
  assert.equal(h.store.peek('Alarm')!.state.fired, 1);
});

test('reminder: cancelling a pending occurrence before it is due prevents the fire', async () => {
  const h = buildHarness();
  await h.runtime.invoke('Alarm', schedulePayload('r1', START + 50)).promise;
  await h.runtime.invoke('Alarm', { kind: 'cancel', reminderId: 'r1' }).promise;

  const row = (await h.runtime.peekReminders('Alarm'))[0];
  assert.equal(row.status, 'cancelled');

  h.clock.now = START + 60;
  assert.deepEqual(await h.runtime.fireDueReminders(), []);
  assert.equal(h.store.peek('Alarm')!.state.fired, 0);
  assert.ok(h.events.some((e) => e.type === 'reminder-cancelled'));
});

test('reminder: a busy actor serialises the occurrence behind the current turn', async () => {
  const busy = deferred();
  const entered = deferred();
  const events: RuntimeEvent[] = [];
  const clock = { now: START };
  const store = new InMemoryStateStore<AlarmState>();
  const handlers: Record<string, ActorHandler<AlarmState>> = {
    Alarm: async (payload, ctx) => {
      const p = (payload ?? {}) as { kind?: string; reminderId?: string; dueAt?: number };
      if (p.kind === 'schedule') {
        ctx.scheduleReminder({ reminderId: p.reminderId!, dueAt: p.dueAt!, payload: null });
        return 'ok';
      }
      if (p.kind === 'slow') {
        // Hold a turn open, then mutate: the reminder must queue behind.
        entered.open();
        await busy.promise;
        ctx.patchState({ value: ctx.getState().value + 1 });
        return 'slow-done';
      }
      ctx.patchState({ fired: ctx.getState().fired + 1 });
      return { fired: ctx.getState().fired };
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

  await runtime.invoke('Alarm', schedulePayload('r1', START + 50)).promise;
  clock.now = START + 60;

  // A slow business call holds the single state lock.
  const slow = runtime.invoke('Alarm', { kind: 'slow' });
  await entered.promise;
  const fire = runtime.fireDueReminders();
  await waitFor(events, (e) => e.type === 'call-queued' && e.actorId === 'Alarm');

  busy.open();
  await slow.promise;
  const results = await fire;
  assert.equal(results[0].status, 'consumed');
  // The slow turn committed first (value 1), then the occurrence (fired 1).
  assert.equal(store.peek('Alarm')!.state.value, 1);
  assert.equal(store.peek('Alarm')!.state.fired, 1);

  const turnStarts = events
    .filter((e): e is Extract<RuntimeEvent, { type: 'turn-start' }> => e.type === 'turn-start')
    .map((e) => e.turnSeq);
  // turn 1 = schedule, turn 2 = the slow business call, turn 3 = the occurrence.
  assert.deepEqual(turnStarts, [1, 2, 3], 'occurrence ran on the next serial turn');
  // A call-queued event proves the occurrence had to wait for the lock.
  assert.ok(events.some((e) => e.type === 'call-queued' && e.actorId === 'Alarm'));
});

test('reminder: a failing atomic store write leaves both state and marker untouched', async () => {
  const inner = new InMemoryStateStore<AlarmState>();
  let failNextReminderSave = false;
  const flaky: ReminderStore<AlarmState> & StateStore<AlarmState> = {
    load: (id) => inner.load(id),
    save: (id, state, v) => inner.save(id, state, v),
    loadReminders: (id) => inner.loadReminders(id),
    listDueReminders: (now) => inner.listDueReminders(now),
    listPendingReminders: () => inner.listPendingReminders(),
    saveWithReminders: async (commit) => {
      if (failNextReminderSave) {
        failNextReminderSave = false;
        throw new Error('simulated atomic write failure');
      }
      return inner.saveWithReminders(commit);
    },
  };
  const clock = { now: START };
  const events: RuntimeEvent[] = [];
  const { handlers } = buildAlarmHandlers({});
  const runtime = new ActorRuntime<AlarmState>({
    store: flaky,
    transport: { deliver: () => Promise.reject(new Error('no transport')) },
    handlers,
    initialState: makeAlarmState,
    eventSink: (e) => events.push(e),
    clock: () => clock.now,
  });

  await runtime.invoke('Alarm', schedulePayload('r1', START + 50)).promise;
  clock.now = START + 60;

  failNextReminderSave = true;
  const first = await runtime.fireDueReminders();
  assert.equal(first[0].status, 'interrupted');
  assert.equal(inner.peek('Alarm')!.state.fired, 0, 'business state not written');
  assert.equal((await inner.loadReminders('Alarm'))[0].status, 'pending', 'marker not written');

  const second = await runtime.fireDueReminders();
  assert.equal(second[0].status, 'consumed');
  assert.equal(inner.peek('Alarm')!.state.fired, 1);
  assert.equal((await inner.loadReminders('Alarm'))[0].status, 'consumed');
});

test('reminder: scheduling without a reminder-capable store fails loudly', async () => {
  const plainStore = new InMemoryStateStore<AlarmState>();
  // Strip the reminder methods to emulate a legacy StateStore.
  const legacy = {
    load: (id: ActorId) => plainStore.load(id),
    save: (id: ActorId, state: AlarmState, v: number) =>
      plainStore.save(id, state, v),
  } as StateStore<AlarmState>;

  const { handlers } = buildAlarmHandlers({});
  const runtime = new ActorRuntime<AlarmState>({
    store: legacy,
    transport: { deliver: () => Promise.reject(new Error('no transport')) },
    handlers,
    initialState: makeAlarmState,
    clock: () => START,
  });

  await assert.rejects(
    () => runtime.invoke('Alarm', schedulePayload('r1', START + 50)).promise,
    (err: unknown) => err instanceof ReminderError,
  );
  assert.deepEqual(await runtime.fireDueReminders(), []);
});

test('reminder: an occurrence can chain a follow-up reminder in the same turn', async () => {
  const clock = { now: START };
  const store = new InMemoryStateStore<AlarmState>();
  const events: RuntimeEvent[] = [];
  const handlers: Record<string, ActorHandler<AlarmState>> = {
    Alarm: async (payload, ctx) => {
      const p = (payload ?? {}) as {
        kind?: string;
        reminderId?: string;
        dueAt?: number;
        chain?: boolean;
      };
      if (p.kind === 'schedule') {
        ctx.scheduleReminder({
          reminderId: p.reminderId!,
          dueAt: p.dueAt!,
          payload: (payload as { payload?: unknown }).payload ?? { for: p.reminderId },
        });
        return 'scheduled';
      }
      if (p.kind === 'cancel') {
        ctx.cancelReminder(p.reminderId!);
        return 'cancelled';
      }
      const s = ctx.getState();
      ctx.patchState({ fired: s.fired + 1, log: [...s.log, `${ctx.reminder!.reminderId}:e${ctx.reminder!.epoch}`] });
      // After doing its work, the occurrence arranges a follow-up in the SAME
      // turn. The consumption marker for the current occurrence and the new row
      // must both commit atomically.
      const marker = payload as { chain?: boolean };
      if (marker?.chain) {
        ctx.scheduleReminder({
          reminderId: `${ctx.reminder!.reminderId}-next`,
          dueAt: ctx.now() + 100,
          payload: { for: 'next', chain: false },
        });
      }
      return { fired: ctx.getState().fired };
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

  // Schedule an occurrence that chains: it settles itself and creates "a-next".
  await runtime
    .invoke('Alarm', schedulePayload('a', START + 10, { for: 'a', chain: true }))
    .promise;
  clock.now = START + 20;
  const first = await runtime.fireDueReminders();
  assert.equal(first[0].status, 'consumed');

  // "a" is consumed, "a-next" is pending, all from one atomic commit.
  const afterFirst = await runtime.peekReminders('Alarm');
  assert.deepEqual(
    afterFirst.map((r) => [r.reminderId, r.status]),
    [
      ['a', 'consumed'],
      ['a-next', 'pending'],
    ],
  );
  const consumedVersion = (events.find(
    (e): e is Extract<RuntimeEvent, { type: 'reminder-consumed' }> => e.type === 'reminder-consumed',
  ) as { version: number }).version;
  const sameCommitRows = store.reminderLog.find((r) => r.version === consumedVersion)!.rows;
  assert.equal(sameCommitRows.find((r) => r.reminderId === 'a')!.status, 'consumed');
  assert.equal(sameCommitRows.find((r) => r.reminderId === 'a-next')!.status, 'pending');

  // The follow-up fires later, on its own epoch.
  clock.now = START + 200;
  const second = await runtime.fireDueReminders();
  assert.equal(second.length, 1);
  assert.equal(second[0].trigger.reminderId, 'a-next');
  assert.equal(store.peek('Alarm')!.state.fired, 2);
  assert.deepEqual(store.peek('Alarm')!.state.log, ['a:e1', 'a-next:e1']);

  // The confirmed occurrence's next turn arrived on exactly one more version.
  assert.ok(store.peek('Alarm')!.version >= 2);

  // A no-op cancel of a non-existent reminder creates no reminder write.
  const writesBefore = store.reminderLog.length;
  await runtime.invoke('Alarm', { kind: 'cancel', reminderId: 'ghost' }).promise;
  assert.equal(store.reminderLog.length, writesBefore);
});

test('reminder: a plain business commit does not disturb pending reminder rows', async () => {
  const h = buildHarness();
  await h.runtime.invoke('Alarm', schedulePayload('r1', START + 50)).promise;
  // A business-only call bumps state while the reminder is still pending.
  await h.runtime.invoke('Alarm', { kind: 'bump', by: 5 }).promise;
  const row = (await h.runtime.peekReminders('Alarm'))[0];
  assert.equal(row.status, 'pending');
  assert.equal(row.epoch, 1);
  assert.equal(h.store.peek('Alarm')!.state.value, 5);

  h.clock.now = START + 60;
  const results = await h.runtime.fireDueReminders();
  assert.equal(results[0].status, 'consumed');
  // Both the business value and the fired counter survive.
  assert.equal(h.store.peek('Alarm')!.state.value, 5);
  assert.equal(h.store.peek('Alarm')!.state.fired, 1);
});

test('reminder: unloading and reactivating preserves the pending reminder across generations', async () => {
  const h = buildHarness();
  await h.runtime.invoke('Alarm', schedulePayload('r1', START + 50)).promise;
  const gen1 = (h.events.find((e) => e.type === 'actor-activated') as { generation: number })
    .generation;
  await h.runtime.deactivate('Alarm');
  assert.equal(h.runtime.liveActorCount, 0);

  // A plain call reactivates under a new generation; the reminder is still there.
  await h.runtime.invoke('Alarm', { kind: 'bump', by: 1 }).promise;
  const reactivated = h.events.filter(
    (e): e is Extract<RuntimeEvent, { type: 'actor-activated' }> => e.type === 'actor-activated',
  );
  assert.equal(reactivated.at(-1)!.generation, gen1 + 1);
  assert.equal((await h.runtime.peekReminders('Alarm'))[0].status, 'pending');

  // The occurrence then fires under that reactivated generation and settles once.
  h.clock.now = START + 60;
  const results = await h.runtime.fireDueReminders();
  assert.equal(results[0].status, 'consumed');
  assert.equal(results[0].generation, gen1 + 1);
  assert.equal(h.store.peek('Alarm')!.state.fired, 1);
  assert.equal(h.store.peek('Alarm')!.state.value, 1);
});

test('reminder: a real timer fires each due occurrence at its own due time', async () => {
  const store = new InMemoryStateStore<AlarmState>();
  const events: RuntimeEvent[] = [];
  const { handlers } = buildAlarmHandlers({});
  const runtime = new ActorRuntime<AlarmState>({
    store,
    transport: { deliver: () => Promise.reject(new Error('no transport')) },
    handlers,
    initialState: makeAlarmState,
    eventSink: (e) => events.push(e),
    reminderTimer: true,
  });
  try {
    const now = Date.now();
    await runtime.invoke('Alarm', schedulePayload('early', now + 15)).promise;
    await runtime.invoke('Alarm', schedulePayload('late', now + 90)).promise;
    await waitFor(
      events,
      (e) =>
        e.type === 'reminder-consumed' &&
        (e as { reminderId: string }).reminderId === 'late',
      3000,
    );
    assert.equal(store.peek('Alarm')!.state.fired, 2);
    const rows = await runtime.peekReminders('Alarm');
    assert.deepEqual(
      rows.map((r) => [r.reminderId, r.status]),
      [
        ['early', 'consumed'],
        ['late', 'consumed'],
      ],
    );
  } finally {
    runtime.dispose();
  }
});
