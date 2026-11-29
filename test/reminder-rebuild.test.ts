/**
 * The headline scenario from the spec, asserted end-to-end on ONE local store:
 *
 *   Rebuild the runtime on the same store (a) BEFORE the occurrence's first
 *   commit and (b) AFTER it, then check the visible reminder state and the
 *   business counter in both worlds.
 *
 * These tests deliberately use two independent runtime objects over a single
 * `InMemoryStateStore` and a shared synthetic clock, mirroring a process
 * restart. No real timers or external services are involved.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ActorRuntime, InMemoryStateStore } from '../src/index.ts';
import type { ActorHandler, ReminderRecord, RuntimeEvent } from '../src/index.ts';
import {
  deferred,
  makeAlarmState,
  type AlarmState,
} from './reminder-helpers.ts';

const START = 3_000_000;

interface World {
  runtime: ActorRuntime<AlarmState>;
  events: RuntimeEvent[];
}

function newRuntime(
  store: InMemoryStateStore<AlarmState>,
  clock: { now: number },
  handlers: Record<string, ActorHandler<AlarmState>>,
): World {
  const events: RuntimeEvent[] = [];
  const runtime = new ActorRuntime<AlarmState>({
    store,
    transport: { deliver: () => Promise.reject(new Error('no transport')) },
    handlers,
    initialState: makeAlarmState,
    eventSink: (e) => events.push(e),
    clock: () => clock.now,
  });
  return { runtime, events };
}

const schedule = (reminderId: string, dueAt: number) => ({
  kind: 'schedule' as const,
  reminderId,
  dueAt,
});

/** Occurrence handler that increments `fired` and optionally blocks/fails. */
function occurrenceHandlers(opts: {
  gate?: Promise<void>;
  failBeforeCommitOnce?: { value: boolean };
}): Record<string, ActorHandler<AlarmState>> {
  return {
    Alarm: async (payload, ctx) => {
      const p = (payload ?? {}) as { kind?: string; reminderId?: string; dueAt?: number };
      if (p.kind === 'schedule') {
        ctx.scheduleReminder({ reminderId: p.reminderId!, dueAt: p.dueAt!, payload: { note: 'alarm' } });
        return { scheduled: p.reminderId };
      }
      if (opts.failBeforeCommitOnce?.value) {
        opts.failBeforeCommitOnce.value = false;
        throw new Error('crash before first commit');
      }
      if (opts.gate) await opts.gate;
      const s = ctx.getState();
      // The ONLY business mutation: increment the counter. It commits together
      // with the consumption marker.
      ctx.patchState({
        fired: s.fired + 1,
        log: [...s.log, `fired:e${ctx.reminder?.epoch}`],
      });
      return { fired: ctx.getState().fired };
    },
  };
}

const rowOf = (rows: ReminderRecord[]): ReminderRecord => {
  assert.equal(rows.length, 1);
  return rows[0];
};

test('rebuild BEFORE first commit: reminder stays visible as pending, counter at 0, then settles once', async () => {
  const store = new InMemoryStateStore<AlarmState>();
  const clock = { now: START };
  const gate = deferred();
  const gen1 = newRuntime(store, clock, occurrenceHandlers({ gate: gate.promise }));

  await gen1.runtime.invoke('Alarm', schedule('daily', START + 100)).promise;
  clock.now = START + 200;

  // Begin the occurrence in the first process and block it before its commit.
  const firstRow = rowOf(await gen1.runtime.peekReminders('Alarm'));
  assert.equal(firstRow.status, 'pending');
  const hanging = gen1.runtime.deliverReminder(
    { actorId: firstRow.actorId, reminderId: firstRow.reminderId, epoch: firstRow.epoch, dueAt: firstRow.dueAt },
  );
  await new Promise((r) => setTimeout(r, 10));

  // ---- CHECK WORLD (a): the durable view the rebuilt runtime will see ----
  assert.equal(rowOf(await gen1.runtime.peekReminders('Alarm')).status, 'pending',
    'no marker landed before the first commit');
  assert.equal(store.peek('Alarm')!.state.fired, 0, 'business counter untouched');

  // ---- rebuild / restart on the same store ----
  gen1.runtime.dispose();
  const gen2 = newRuntime(store, clock, occurrenceHandlers({}));
  assert.equal(gen2.runtime.liveActorCount, 0);

  // The rebuilt runtime sees the pending occurrence and can execute it.
  assert.equal(rowOf(await gen2.runtime.peekReminders('Alarm')).status, 'pending');
  const results = await gen2.runtime.fireDueReminders();
  assert.equal(results.length, 1);
  assert.equal(results[0].status, 'consumed');
  assert.equal(store.peek('Alarm')!.state.fired, 1, 'counter advanced exactly once after rebuild');
  assert.equal(rowOf(await gen2.runtime.peekReminders('Alarm')).status, 'consumed');

  // The abandoned first attempt finally resumes; its stale-version commit is
  // rejected by optimistic concurrency (or superseded), so it cannot double-count.
  gate.open();
  const orphan = await hanging;
  assert.equal(orphan.status, 'interrupted');
  assert.equal(store.peek('Alarm')!.state.fired, 1, 'the orphaned attempt settled nothing');
  assert.equal(rowOf(await gen2.runtime.peekReminders('Alarm')).status, 'consumed');
});

test('rebuild AFTER first commit: reminder visible as consumed, counter 1, late trigger is a no-op', async () => {
  const store = new InMemoryStateStore<AlarmState>();
  const clock = { now: START };
  const gen1 = newRuntime(store, clock, occurrenceHandlers({}));

  await gen1.runtime.invoke('Alarm', schedule('daily', START + 100)).promise;
  clock.now = START + 200;
  const first = await gen1.runtime.fireDueReminders();
  assert.equal(first[0].status, 'consumed');

  // ---- CHECK WORLD (b): committed view ----
  const committed = rowOf(await gen1.runtime.peekReminders('Alarm'));
  assert.equal(committed.status, 'consumed');
  assert.equal(committed.epoch, 1);
  assert.equal(committed.settledAt, START + 200);
  assert.equal(store.peek('Alarm')!.state.fired, 1);

  // ---- rebuild / restart on the same store ----
  gen1.runtime.dispose();
  const gen2 = newRuntime(store, clock, occurrenceHandlers({}));

  // No pending occurrence remains, so a scan does nothing.
  assert.deepEqual(await gen2.runtime.fireDueReminders(), []);
  assert.equal(store.peek('Alarm')!.state.fired, 1);

  // A late duplicate trigger from the old instance is rejected; still one.
  const late = await gen2.runtime.deliverReminder(
    { actorId: committed.actorId, reminderId: committed.reminderId, epoch: committed.epoch, dueAt: committed.dueAt },
    { force: true },
  );
  assert.equal(late.status, 'already-settled');
  assert.equal(store.peek('Alarm')!.state.fired, 1);
});

test('rebuild BEFORE commit with a pre-commit FAILURE re-dispatches and counts once', async () => {
  const store = new InMemoryStateStore<AlarmState>();
  const clock = { now: START };
  const failOnce = { value: true };
  const gen1 = newRuntime(store, clock, occurrenceHandlers({ failBeforeCommitOnce: failOnce }));

  await gen1.runtime.invoke('Alarm', schedule('daily', START + 100)).promise;
  clock.now = START + 200;
  const failed = await gen1.runtime.fireDueReminders();
  assert.equal(failed[0].status, 'interrupted');
  assert.equal(rowOf(await gen1.runtime.peekReminders('Alarm')).status, 'pending');
  assert.equal(store.peek('Alarm')!.state.fired, 0);

  gen1.runtime.dispose();
  const gen2 = newRuntime(store, clock, occurrenceHandlers({}));
  const retried = await gen2.runtime.fireDueReminders();
  assert.equal(retried[0].status, 'consumed');
  assert.equal(store.peek('Alarm')!.state.fired, 1);
  assert.equal(rowOf(await gen2.runtime.peekReminders('Alarm')).status, 'consumed');
});

test('rebuild gives re-scheduled ids a fresh epoch the restarted runtime honours', async () => {
  const store = new InMemoryStateStore<AlarmState>();
  const clock = { now: START };
  const gen1 = newRuntime(store, clock, occurrenceHandlers({}));

  await gen1.runtime.invoke('Alarm', schedule('daily', START + 100)).promise;
  clock.now = START + 200;
  await gen1.runtime.fireDueReminders();
  assert.equal(store.peek('Alarm')!.state.fired, 1);

  // Re-arrange the same id AFTER consumption (still in gen 1).
  await gen1.runtime.invoke('Alarm', schedule('daily', START + 500)).promise;
  const gen1Row = rowOf(await gen1.runtime.peekReminders('Alarm'));
  assert.equal(gen1Row.epoch, 2);
  assert.equal(gen1Row.status, 'pending');

  gen1.runtime.dispose();
  const gen2 = newRuntime(store, clock, occurrenceHandlers({}));

  // The restarted runtime sees epoch 2 pending and refuses the epoch-1 trigger.
  const stale = await gen2.runtime.deliverReminder(
    { actorId: 'Alarm', reminderId: 'daily', epoch: 1, dueAt: START + 100 },
    { force: true },
  );
  assert.equal(stale.status, 'stale-epoch');
  assert.equal(store.peek('Alarm')!.state.fired, 1);

  clock.now = START + 600;
  const fired = await gen2.runtime.fireDueReminders();
  assert.equal(fired.length, 1);
  assert.equal(fired[0].trigger.epoch, 2);
  assert.equal(fired[0].status, 'consumed');
  assert.equal(store.peek('Alarm')!.state.fired, 2);
  assert.equal(rowOf(await gen2.runtime.peekReminders('Alarm')).epoch, 2);
  assert.deepEqual(store.peek('Alarm')!.state.log, ['fired:e1', 'fired:e2']);
});

test('rebuild never double-counts when the two runtimes overlap on the same store', async () => {
  const store = new InMemoryStateStore<AlarmState>();
  const clock = { now: START };
  const handlers = occurrenceHandlers({});

  await newRuntime(store, clock, handlers)
    .runtime.invoke('Alarm', schedule('daily', START + 100))
    .promise;
  clock.now = START + 200;

  // Both runtimes scan the same due occurrence concurrently (overlap during a
  // rolling restart). Exactly one consumption may land.
  const a = newRuntime(store, clock, handlers);
  const b = newRuntime(store, clock, handlers);
  const [ra, rb] = await Promise.all([
    a.runtime.fireDueReminders(),
    b.runtime.fireDueReminders(),
  ]);
  const statuses = [...ra, ...rb].map((r) => r.status).sort();
  assert.deepEqual(statuses, ['consumed', 'interrupted']);
  assert.equal(store.peek('Alarm')!.state.fired, 1);
  assert.equal(rowOf(await store.loadReminders('Alarm')).status, 'consumed');
});

test('rebuild: the visible reminder table is exactly what the store holds', async () => {
  const store = new InMemoryStateStore<AlarmState>();
  const clock = { now: START };
  const gen1 = newRuntime(store, clock, occurrenceHandlers({}));
  await gen1.runtime.invoke('Alarm', schedule('a', START + 100)).promise;
  await gen1.runtime.invoke('Alarm', schedule('b', START + 300)).promise;
  clock.now = START + 150;
  await gen1.runtime.fireDueReminders();
  gen1.runtime.dispose();

  const gen2 = newRuntime(store, clock, occurrenceHandlers({}));
  const visible = await gen2.runtime.peekReminders('Alarm');
  const durable = await store.loadReminders('Alarm');
  assert.deepEqual(visible, durable);
  assert.deepEqual(
    visible.map((r) => [r.reminderId, r.status]),
    [
      ['a', 'consumed'],
      ['b', 'pending'],
    ],
  );
  assert.equal(store.peek('Alarm')!.state.fired, 1);
});
