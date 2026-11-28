/**
 * Runnable demo of the reentrant A -> B -> A cycle, including a foreign call
 * chain that queues behind the suspended actor. Run with:
 *
 *   node examples/cycle-demo.ts
 *
 * It prints, in order: turn starts/commits, queueing of the foreign chain,
 * state versions after each durable commit and the generation stamped on
 * every reply — proving foreign observers only see complete turn boundaries.
 */

import { ActorRuntime } from '../src/runtime.ts';
import { InMemoryStateStore } from '../src/adapters/memory-store.ts';
import { LocalTransport } from '../src/adapters/local-transport.ts';
import type { ActorContext, ActorHandler, RuntimeEvent } from '../src/types.ts';

interface State {
  actorId: string;
  value: number;
  log: string[];
}

const initial = (actorId: string): State => ({ actorId, value: 0, log: [] });

const handlers: Record<string, ActorHandler<State>> = {
  A: async (payload, ctx: ActorContext<State>) => {
    if (payload === 'reenter') {
      const s = ctx.getState();
      s.log.push(`A.reenter@turn${ctx.turnSeq} saw value=${s.value}`);
      ctx.patchState({ value: s.value + 2 });
      return { at: 'A.reenter', turn: ctx.turnSeq };
    }
    if (payload === 'foreign') {
      const s = ctx.getState();
      s.log.push(`A.foreign@turn${ctx.turnSeq} saw value=${s.value}`);
      ctx.patchState({ value: s.value + 100 });
      return { at: 'A.foreign', saw: s.value };
    }
    // 'cycle'
    const s1 = ctx.getState();
    s1.log.push(`A.cycle@turn${ctx.turnSeq} start value=${s1.value}`);
    ctx.patchState({ value: s1.value + 1 });
    const b = await ctx.call<{ at: string }>('B', { from: 'A' });
    const s2 = ctx.getState();
    s2.log.push(`A.cycle@turn${ctx.turnSeq} resume value=${s2.value}`);
    ctx.patchState({ value: s2.value + 10 });
    return { at: 'A', b, finalValue: s2.value + 10 };
  },

  B: async (_payload, ctx: ActorContext<State>) => {
    const s1 = ctx.getState();
    s1.log.push(`B@turn${ctx.turnSeq} first half value=${s1.value}`);
    ctx.patchState({ value: s1.value + 100 });
    const a = await ctx.call<{ at: string }>('A', 'reenter');
    const s2 = ctx.getState();
    s2.log.push(`B@turn${ctx.turnSeq} second half value=${s2.value}`);
    ctx.patchState({ value: s2.value + 1000 });
    return { at: 'B', a, finalValue: s2.value + 1000 };
  },
};

const events: RuntimeEvent[] = [];
const store = new InMemoryStateStore<State>();
const runtime = new ActorRuntime<State>({
  store,
  transport: { deliver: async (req) => transport.deliver(req) },
  handlers,
  initialState: initial,
  eventSink: (e) => events.push(e),
});
const transport = new LocalTransport((req) => runtime.receive(req));

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const cycle = runtime.invoke('A', 'cycle');
await sleep(5);
// A foreign chain while A is suspended: it must queue, not see partial state.
const foreign = runtime.invoke('A', 'foreign');

const cycleResult = await cycle.promise;
const foreignResult = await foreign.promise;

const indent = (e: RuntimeEvent): string => {
  switch (e.type) {
    case 'turn-start':
      return `  turn #${e.turnSeq} START  actor=${e.actorId} chain=${e.chainId} gen=${e.generation}`;
    case 'turn-committed':
      return `  turn #${e.turnSeq} COMMIT actor=${e.actorId} version=${e.version} dirty=${e.dirty}`;
    case 'call-queued':
      return `  >> QUEUED actor=${e.actorId} chain=${e.chainId} reentrant=${e.reentrant}`;
    case 'segment-suspended':
      return `  -- SUSPEND actor=${e.actorId} after turn #${e.turnSeq} -> call ${e.downstreamCallId} on ${e.target}`;
    case 'segment-resumed':
      return `  ++ RESUME  actor=${e.actorId} new turn #${e.newTurnSeq} gen=${e.generation}`;
    case 'reply-delivered':
      return `  << REPLY  actor=${e.actorId} gen=${e.generation} stateVersion=${e.stateVersion} ok=${e.ok}`;
    default:
      return `  ${e.type}`;
  }
};

console.log('Runtime event order (turn boundaries):');
for (const e of events) {
  if (
    ['turn-start', 'turn-committed', 'call-queued', 'segment-suspended', 'segment-resumed', 'reply-delivered'].includes(
      e.type,
    )
  ) {
    console.log(indent(e));
  }
}

console.log('\nResults:');
console.log('  cycle   ->', JSON.stringify(cycleResult));
console.log('  foreign ->', JSON.stringify(foreignResult));
console.log('\nFinal persisted state:');
console.log('  A:', JSON.stringify(store.peek('A')));
console.log('  B:', JSON.stringify(store.peek('B')));
