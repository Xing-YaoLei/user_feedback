/**
 * Runnable demo of durable one-shot reminders. Run with:
 *
 *   node examples/reminder-demo.ts
 *
 * It prints, in order: the scheduling turn, the actor being unloaded (so the
 * reminder outlives the live instance), the reminder firing on a synthetic
 * clock (which re-activates the actor), the atomic state+marker commit, and
 * finally that a second scan / late duplicate trigger settles nothing.
 */

import { ActorRuntime } from '../src/runtime.ts';
import { InMemoryStateStore } from '../src/adapters/memory-store.ts';
import type {
  ActorContext,
  ActorHandler,
  RuntimeEvent,
} from '../src/types.ts';

interface State {
  actorId: string;
  fired: number;
  log: string[];
}

const initial = (actorId: string): State => ({ actorId, fired: 0, log: [] });

// A controllable synthetic clock: due times are data, not wall-clock waits.
let now = 0;
const clock = (): number => now;

const handlers: Record<string, ActorHandler<State>> = {
  Wakeup: async (payload, ctx: ActorContext<State>) => {
    const p = payload as {
      kind?: string;
      reminderId?: string;
      dueAt?: number;
    };
    if (p?.kind === 'schedule') {
      ctx.scheduleReminder({
        reminderId: p.reminderId!,
        dueAt: p.dueAt!,
        payload: { message: 'wake up!' },
      });
      return { scheduled: p.reminderId, at: ctx.now() };
    }
    // Reminder occurrence: ctx.reminder describes what fired.
    const s = ctx.getState();
    ctx.patchState({
      fired: s.fired + 1,
      log: [...s.log, `${ctx.reminder!.reminderId}@e${ctx.reminder!.epoch}`],
    });
    return { fired: s.fired };
  },
};

const store = new InMemoryStateStore<State>();
const events: RuntimeEvent[] = [];
const runtime = new ActorRuntime<State>({
  store,
  transport: { deliver: () => Promise.reject(new Error('no transport used')) },
  handlers,
  initialState: initial,
  eventSink: (e) => events.push(e),
  clock,
});

const printEvents = (): void => {
  for (const e of events) {
    const id = 'reminderId' in e ? ` ${e.reminderId}` : '';
    const extra =
      e.type === 'turn-committed'
        ? ` v${e.version}${e.dirty ? ' (dirty)' : ''}`
        : e.type === 'reminder-consumed'
          ? ` v${e.version}`
          : e.type === 'actor-activated' || e.type === 'actor-deactivated'
            ? ` g${e.generation}`
            : '';
    console.log(`  ${e.type}${id}${extra}`);
  }
  events.length = 0;
};

console.log('1) schedule a reminder for t=1000');
now = 0;
await runtime.invoke('Wakeup', { kind: 'schedule', reminderId: 'alarm', dueAt: 1000 })
  .promise;
printEvents();
console.log('   durable rows:', (await runtime.peekReminders('Wakeup')).map((r) => `${r.reminderId}/e${r.epoch}=${r.status}`));

console.log('\n2) unload the actor; the reminder must survive');
await runtime.deactivate('Wakeup');
printEvents();
console.log('   live actors:', runtime.liveActorCount);

console.log('\n3) advance the clock and fire due reminders');
now = 1200;
const results = await runtime.fireDueReminders();
printEvents();
console.log('   results:', results.map((r) => `${r.status} (gen ${r.generation}, v${r.version})`));
console.log('   business state:', store.peek('Wakeup')!.state);

console.log('\n4) fire again and replay a late trigger: nothing settles twice');
const again = await runtime.fireDueReminders();
const late = await runtime.deliverReminder(
  { actorId: 'Wakeup', reminderId: 'alarm', epoch: 1, dueAt: 1000 },
  { force: true },
);
console.log('   second scan:', again.length, 'deliveries; late trigger:', late.status);
console.log('   business state unchanged:', store.peek('Wakeup')!.state);
printEvents();
