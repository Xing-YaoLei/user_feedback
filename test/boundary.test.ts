import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ActorRuntime,
  InMemoryStateStore,
  LocalTransport,
  TurnEndedError,
  StaleReplyError,
  CancelledError,
} from '../src/index.ts';
import type {
  ActorContext,
  ActorHandler,
  ActorReply,
  ActorRequest,
  RuntimeEvent,
} from '../src/index.ts';
import { Gate, makeCounterState, type CounterState } from './helpers.ts';

type RT = ActorRuntime<CounterState>;

function makeRuntime(
  handlers: Record<string, ActorHandler<CounterState>>,
  events: RuntimeEvent[] = [],
  interceptor?: ConstructorParameters<typeof LocalTransport>[1],
): { runtime: RT; store: InMemoryStateStore<CounterState> } {
  const store = new InMemoryStateStore<CounterState>();
  const runtime = new ActorRuntime<CounterState>({
    store,
    transport: { deliver: async (req) => transport.deliver(req) },
    handlers,
    initialState: makeCounterState,
    eventSink: (e) => events.push(e),
  });
  const transport = new LocalTransport((req) => runtime.receive(req), interceptor);
  return { runtime, store };
}

const waitFor = (
  events: RuntimeEvent[],
  predicate: (e: RuntimeEvent) => boolean,
  timeoutMs = 3000,
): Promise<RuntimeEvent> =>
  new Promise((resolve, reject) => {
    const existing = events.find(predicate);
    if (existing) return resolve(existing);
    const deadline = setTimeout(
      () => reject(new Error('waitFor timed out: ' + events.map((e) => e.type).join(','))),
      timeoutMs,
    );
    const timer = setInterval(() => {
      const hit = events.find(predicate);
      if (hit) {
        clearTimeout(deadline);
        clearInterval(timer);
        resolve(hit);
      }
    }, 2);
  });

const tick = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms));

test('boundary: reading/writing via a suspended turn context throws TurnEndedError', async () => {
  const events: RuntimeEvent[] = [];
  const releaseHanging = new Gate();
  let capturedCtx: ActorContext<CounterState> | null = null;
  let resumedTurnSeq = -1;

  const handlers: Record<string, ActorHandler<CounterState>> = {
    Root: async (_p, ctx) => {
      capturedCtx = ctx;
      ctx.patchState({ value: 1 });
      const v = await ctx.call<number>('Hanging', 'go');
      // The reply granted a NEW turn: the same context works again.
      resumedTurnSeq = ctx.turnSeq;
      return v;
    },
    Hanging: async () => {
      await releaseHanging.promise;
      return 42;
    },
  };

  const { runtime } = makeRuntime(handlers, events);
  const invocation = runtime.invoke<number>('Root', 'go');
  await waitFor(events, (e) => e.type === 'segment-suspended' && e.actorId === 'Root');

  // Root is suspended: its bound turn ended at the commit, so every state
  // operation on the captured (old) context must fail.
  assert.ok(capturedCtx);
  const probeResults: Error[] = [];
  for (const op of [
    () => capturedCtx!.getState(),
    () => capturedCtx!.setState(makeCounterState('Root')),
    () => capturedCtx!.patchState({ value: 0 }),
    () => capturedCtx!.turnSeq,
  ]) {
    try {
      op();
    } catch (e) {
      probeResults.push(e as Error);
    }
  }
  assert.equal(probeResults.length, 4);
  assert.ok(probeResults.every((e) => e instanceof TurnEndedError));

  releaseHanging.open();
  const result = await invocation.promise;
  assert.equal(result, 42);
  // After the reply a new turn rebound the same context object and it worked:
  // the resumed turn is a strictly later sequence than the suspended turn (1).
  assert.equal(resumedTurnSeq, 2);
  // Once the segment fully ends, its context is closed and access is rejected.
  assert.throws(() => capturedCtx!.turnSeq, TurnEndedError);
});

test('boundary: each actor admits only one state-holding segment at a time', async () => {
  const events: RuntimeEvent[] = [];
  // Down's first turn blocks on a gate so the second chain demonstrably queues
  // while the first holds the single state lock. Both chains invoke Down
  // directly so nothing is blocked behind an intermediate suspended actor.
  const releaseFirst = new Gate();
  const handlers: Record<string, ActorHandler<CounterState>> = {
    Down: async (p, ctx) => {
      const first = (p as { tag?: string })?.tag === 'first';
      ctx.patchState({ value: ctx.getState().value + 1 });
      if (first) await releaseFirst.promise;
      return 'down-done';
    },
  };
  const { runtime } = makeRuntime(handlers, events);

  const c1 = runtime.invoke('Down', { tag: 'first' });
  await waitFor(events, (e) => e.type === 'turn-start' && e.actorId === 'Down');
  const c2 = runtime.invoke('Down', { tag: 'second' });
  await waitFor(events, (e) => e.type === 'call-queued' && e.actorId === 'Down');
  assert.equal(
    (runtime.debugActor('Down') as { scheduler: { queued: unknown[] } }).scheduler.queued.length,
    1,
  );

  // Releasing the first call lets it finish; the queued second then runs on a
  // fresh turn of the SAME serial scheduler.
  releaseFirst.open();
  const [r1, r2] = await Promise.all([c1.promise, c2.promise]);
  assert.equal(r1, 'down-done');
  assert.equal(r2, 'down-done');
  const downTurns = events.filter(
    (e): e is Extract<RuntimeEvent, { type: 'turn-start' }> =>
      e.type === 'turn-start' && e.actorId === 'Down',
  );
  assert.deepEqual(downTurns.map((e) => e.turnSeq), [1, 2]);
});

test('boundary: old-generation reply cannot operate a reactivated instance', async () => {
  const events: RuntimeEvent[] = [];
  let releaseHeld: (() => void) | null = null;
  const interceptor = async (
    req: ActorRequest,
    next: (r: ActorRequest) => Promise<ActorReply>,
  ): Promise<ActorReply> => {
    const reply = await next(req);
    // Hold ONLY the first chain's Callee reply; later chains pass straight
    // through so they can complete without touching the held gate.
    if (req.target === 'Callee' && req.chainId === heldChain) {
      await new Promise<void>((resolve) => {
        releaseHeld = resolve;
      });
    }
    return reply;
  };

  const handlers: Record<string, ActorHandler<CounterState>> = {
    Caller: async (_p, ctx) => {
      ctx.patchState({ value: ctx.getState().value + 1 });
      return await ctx.call('Callee', 'ping');
    },
    Callee: async (_p, ctx) => {
      ctx.patchState({ value: ctx.getState().value + 7 });
      return 'callee-done';
    },
  };
  const { runtime, store } = makeRuntime(handlers, events, interceptor);

  const handle = runtime.invoke('Caller', 'go');
  const heldChain = handle.chainId;
  await waitFor(events, (e) => e.type === 'segment-suspended' && e.actorId === 'Caller');

  // Cancel chain-1 so its segment ends, then force the Caller cell through a
  // deactivate/reactivate generation change while the reply is still held.
  handle.cancel('gen test');
  await assert.rejects(() => handle.promise, CancelledError);
  await runtime.deactivate('Caller');
  const genBefore = (
    events.filter((e) => e.type === 'actor-activated').at(-1) as { generation: number }
  ).generation;

  // A fresh chain runs to completion and reactivates Caller under generation 2.
  const fresh = await runtime.invoke<unknown>('Caller', 'fresh').promise;
  assert.equal(fresh, 'callee-done');
  const genAfter = (
    events.filter((e) => e.type === 'actor-activated').at(-1) as { generation: number }
  ).generation;
  assert.ok(genAfter > genBefore);

  // Now release the OLD chain's held reply: it must be dropped as stale and
  // never mutate the generation-2 instance.
  assert.equal(typeof releaseHeld, 'function');
  releaseHeld!();
  await tick(10);
  const dropped = events.filter(
    (e): e is Extract<RuntimeEvent, { type: 'reply-dropped-stale' }> =>
      e.type === 'reply-dropped-stale',
  );
  assert.equal(dropped.length, 1);
  assert.match(dropped[0].reason, /segment already ended/);
  const freshReply = events
    .filter((e): e is Extract<RuntimeEvent, { type: 'reply-delivered' }> => e.type === 'reply-delivered')
    .at(-1)!;
  assert.equal(freshReply.generation, genAfter);
  assert.ok(store.peek('Caller')!.version >= 1);

  // And the guard error type is directly constructible for callers that catch it.
  const guard = new StaleReplyError('generation changed');
  assert.equal(guard.name, 'StaleReplyError');
});

test('boundary: optimistic store conflict surfaces and does not corrupt the instance', async () => {
  const events: RuntimeEvent[] = [];
  const handlers: Record<string, ActorHandler<CounterState>> = {
    A: async (_p, ctx) => {
      ctx.patchState({ value: ctx.getState().value + 1 });
      return 'ok';
    },
  };
  const { runtime, store } = makeRuntime(handlers, events);

  // First call establishes version 1.
  await runtime.invoke('A', 'x').promise;
  assert.equal(store.peek('A')!.version, 1);

  // Tamper with the external store to simulate a lost optimistic update.
  const tampered = store.peek('A')!;
  await store.save('A', { ...tampered.state, value: 999 }, tampered.version);
  assert.equal(store.peek('A')!.version, 2);

  // The runtime instance still expects v1; its next save must conflict.
  await assert.rejects(
    () => runtime.invoke('A', 'x').promise,
    /StateConflictError|conflict/,
  );
});
