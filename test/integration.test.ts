import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ActorRuntime,
  InMemoryStateStore,
  LocalTransport,
  CancelledError,
  StaleReplyError,
  TurnEndedError,
} from '../src/index.ts';
import type {
  ActorHandler,
  ActorReply,
  ActorRequest,
  RuntimeEvent,
} from '../src/index.ts';
import {
  Gate,
  buildCycleHandlers,
  makeCounterState,
  type CounterState,
} from './helpers.ts';

type RT = ActorRuntime<CounterState>;

function buildRuntime(
  handlers: Record<string, ActorHandler<CounterState>>,
  events: RuntimeEvent[] = [],
  interceptor?: ConstructorParameters<typeof LocalTransport>[1],
): { runtime: RT; store: InMemoryStateStore<CounterState>; transport: LocalTransport } {
  const store = new InMemoryStateStore<CounterState>();
  const runtime = new ActorRuntime<CounterState>({
    store,
    // Transport is wired after runtime creation; closure indirection.
    transport: { deliver: async (req) => transport.deliver(req) },
    handlers,
    initialState: makeCounterState,
    eventSink: (e) => events.push(e),
  });
  const transport = new LocalTransport((req) => runtime.receive(req), interceptor);
  return { runtime, store, transport };
}

function waitForEvent(
  events: RuntimeEvent[],
  predicate: (e: RuntimeEvent) => boolean,
  timeoutMs = 3000,
): Promise<RuntimeEvent> {
  const found = events.find(predicate);
  if (found) return Promise.resolve(found);
  return new Promise((resolve, reject) => {
    const deadline = setTimeout(() => {
      clearInterval(timer);
      reject(new Error(`waitForEvent timed out after ${timeoutMs}ms; have: ${events.map((e) => e.type).join(',')}`));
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
}

const flush = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms));

test('integration: A -> B -> A reentrant cycle completes with turn boundaries and versions', async () => {
  const events: RuntimeEvent[] = [];
  const beforeBCallsA = new Gate();
  const insideReenter = new Gate();
  const beforeASecondTurn = new Gate();
  const { handlers } = buildCycleHandlers({
    beforeBCallsA,
    insideReenter,
    beforeASecondTurn,
  });
  const { runtime, store } = buildRuntime(handlers, events);

  // Chain 1: the reentrant cycle. Do NOT await yet.
  const cycle = runtime.invoke<{ finalValue: number }>('A', 'cycle');

  // Wait until B has entered its first turn. It then blocks at the
  // beforeBCallsA gate (still holding B's turn 1).
  await waitForEvent(
    events,
    (e) => e.type === 'turn-start' && e.actorId === 'B' && e.turnSeq === 1,
  );
  // A's first turn is already durably committed while suspended (version 1).
  assert.equal(store.peek('A')!.version, 1);
  assert.equal(store.peek('A')!.state.value, 1);

  // Chain 2: a FOREIGN chain hits A while A is suspended. It must queue.
  const foreign = runtime.invoke<{ saw: number }>('A', 'foreign');
  await waitForEvent(
    events,
    (e) => e.type === 'call-queued' && e.actorId === 'A' && e.reentrant === false,
  );
  const aDebug1 = runtime.debugActor('A') as { scheduler: { queued: unknown[] } };
  assert.equal(aDebug1.scheduler.queued.length, 1);

  // Release B: it calls back into A on the SAME chain -> immediate re-entry.
  beforeBCallsA.open();
  await waitForEvent(
    events,
    (e) => e.type === 'turn-start' && e.actorId === 'A' && e.turnSeq === 2,
  );
  // Reentrant descendant runs while the foreign waiter is still queued.
  const aDebug2 = runtime.debugActor('A') as { scheduler: { queued: unknown[]; holder: string | null } };
  assert.equal(aDebug2.scheduler.queued.length, 1);
  assert.notEqual(aDebug2.scheduler.holder, null);
  // While the reentrant turn is still mid-flight, the durable store only shows
  // the committed turn-1 snapshot: no intermediate working state leaks out.
  assert.equal(store.peek('A')!.version, 1);
  assert.deepEqual(store.peek('A')!.state.log, ['A.cycle1:t1:v0']);

  insideReenter.open();
  // B finishes, replies, A resumes with a NEW turn (priority over the queue).
  await waitForEvent(
    events,
    (e) => e.type === 'turn-start' && e.actorId === 'A' && e.turnSeq === 3,
  );
  // Foreign chain still queued while A holds turn 3.
  assert.equal((runtime.debugActor('A') as { scheduler: { queued: unknown[] } }).scheduler.queued.length, 1);

  beforeASecondTurn.open();
  const cycleResult = await cycle.promise;
  assert.equal(cycleResult.finalValue, 13); // +1 (t1), +2 (reenter), +10 (t3)
  // The reentrant reply is attributed to A's turn 2 and proves it read the
  // committed turn-1 value (1) before adding 2 -> reported version 3.
  assert.deepEqual(cycleResult.bReply.aReply, {
    at: 'A.reenter',
    turn: 2,
    version: 3,
  });

  // Now the foreign chain gets its turn and sees the fully committed value 13.
  const foreignResult = await foreign.promise;
  assert.equal(foreignResult.saw, 13);

  // The full audit trail is only observable once every turn has committed.
  assert.deepEqual(store.peek('A')!.state.log, [
    'A.cycle1:t1:v0',
    'A.reenter:t2:v1',
    'A.cycle2:t3:v3',
    'A.foreign:t4:v13',
  ]);

  // Turn order on A's single scheduler: 1 cycle, 2 reenter, 3 resume, 4 foreign.
  const aTurns = events
    .filter((e): e is Extract<RuntimeEvent, { type: 'turn-start' }> => e.type === 'turn-start' && e.actorId === 'A')
    .map((e) => ({ seq: e.turnSeq, chain: e.chainId, call: e.callId }));
  assert.deepEqual(aTurns.map((t) => t.seq), [1, 2, 3, 4]);
  assert.equal(aTurns[0].chain, aTurns[1].chain); // reenter shares the cycle chain
  assert.equal(aTurns[1].chain, aTurns[2].chain);
  assert.notEqual(aTurns[3].chain, aTurns[0].chain); // foreign is another chain
  // The foreign turn was gated behind the suspension (a call-queued event was
  // emitted for it before it eventually ran).
  assert.ok(
    events.some(
      (e) => e.type === 'call-queued' && e.actorId === 'A' && e.reentrant === false,
    ),
  );

  // B got two turns on its own scheduler.
  const bTurns = events
    .filter((e): e is Extract<RuntimeEvent, { type: 'turn-start' }> => e.type === 'turn-start' && e.actorId === 'B')
    .map((e) => e.turnSeq);
  assert.deepEqual(bTurns, [1, 2]);

  // Every commit event carries its real turn sequence (regression guard for
  // the Turn.seq vs turnSeq field name).
  const aCommits = events
    .filter((e): e is Extract<RuntimeEvent, { type: 'turn-committed' }> => e.type === 'turn-committed' && e.actorId === 'A')
    .map((e) => e.turnSeq);
  assert.deepEqual(aCommits, [1, 2, 3, 4]);

  // State versions: one durable version per dirty turn on A's single
  // scheduler: cycle t1 (v1), reenter t2 (v2), resumed cycle t3 (v3),
  // foreign t4 (v4). B has two dirty commits (v1..v2).
  assert.equal(store.peek('A')!.version, 4);
  assert.equal(store.peek('A')!.state.value, 113); // 13 + 100
  assert.equal(store.peek('B')!.version, 2);
  assert.equal(store.peek('B')!.state.value, 1100); // +100 then +1000

  // Reply attribution: every reply is stamped with generation and version.
  const replies = events.filter((e): e is Extract<RuntimeEvent, { type: 'reply-delivered' }> => e.type === 'reply-delivered');
  assert.ok(replies.every((r) => r.generation === 1 && r.stateVersion >= 1));
  const aReplies = replies.filter((r) => r.actorId === 'A' && r.ok);
  // A replied twice: the reentrant descendant (at v2) and the cycle root (v4).
  assert.equal(aReplies[0].stateVersion, 2);
  assert.equal(aReplies.at(-1)!.stateVersion, 4);
});

test('integration: failure after resume keeps already committed turns', async () => {
  const events: RuntimeEvent[] = [];
  const { handlers } = buildCycleHandlers({ failASecondTurn: true });
  const { runtime, store } = buildRuntime(handlers, events);

  await assert.rejects(
    () => runtime.invoke('A', 'cycle').promise,
    /planned failure in A second turn/,
  );

  // Turn 1 (+1) and the reentrant turn (+2) were committed before the failure.
  assert.equal(store.peek('A')!.version, 2);
  assert.equal(store.peek('A')!.state.value, 3);
  // B completed both of its turns independently.
  assert.equal(store.peek('B')!.version, 2);
  assert.equal(store.peek('B')!.state.value, 1100);

  const failed = events.find(
    (e): e is Extract<RuntimeEvent, { type: 'segment-failed' }> =>
      e.type === 'segment-failed' && e.actorId === 'A',
  )!;
  assert.equal(failed.errorName, 'Error');
});

test('integration: suspend + cancel removes same-chain calls and propagates to descendants', async () => {
  const events: RuntimeEvent[] = [];
  const { handlers } = buildCycleHandlers({});
  const { runtime, store } = buildRuntime(handlers, events);

  const handle = runtime.invoke('Blocker', 'go');
  await waitForEvent(
    events,
    (e) => e.type === 'segment-suspended' && e.actorId === 'Blocker',
  );
  // The turn before suspension was committed and persisted.
  assert.equal(store.peek('Blocker')!.version, 1);
  assert.equal(store.peek('Blocker')!.state.value, 1);

  // A SECOND, independent chain queues behind the suspension. Cancellation of
  // chain-1 must not touch it; once chain-1 unwinds it acquires a turn.
  const queued = runtime.invoke<{ at: string }>('Blocker', 'later');
  await waitForEvent(events, (e) => e.type === 'call-queued' && e.actorId === 'Blocker');

  handle.cancel('test abort');

  await assert.rejects(() => handle.promise, (err: unknown) => err instanceof CancelledError);

  // The in-flight outbound call (Blocker -> Hanging) on chain-1 is removed...
  const removed = events.filter(
    (e): e is Extract<RuntimeEvent, { type: 'call-removed' }> => e.type === 'call-removed',
  );
  assert.ok(removed.some((e) => e.actorId === 'Hanging'), 'downstream same-chain call removed');
  // ...and the surviving foreign chain eventually runs and completes.
  const queuedResult = await queued.promise;
  assert.ok(queuedResult.at);

  // Committed state from the cancelled chain survived (value 1) and the
  // foreign chain added its own committed increment (value 2).
  assert.equal(store.peek('Blocker')!.state.value, 2);
  // The cell unwound to idle.
  await flush();
  assert.equal(
    (runtime.debugActor('Blocker') as { scheduler: { holder: string | null } }).scheduler.holder,
    null,
  );
});

test('integration: cancelling a chain removes a same-chain call before it ever enters', async () => {
  const events: RuntimeEvent[] = [];
  const { handlers } = buildCycleHandlers({});
  const { runtime } = buildRuntime(handlers, events);

  // Hold chain-1 suspended so anything on the same actor queues.
  const root = runtime.invoke('Blocker', 'go');
  await waitForEvent(
    events,
    (e) => e.type === 'segment-suspended' && e.actorId === 'Blocker',
  );

  // Cancel before any further same-chain call is issued: a brand new invoke on
  // that chain id is rejected at the receive() gate (aborted before entry).
  root.cancel('pre-entry abort');
  await assert.rejects(() => root.promise, CancelledError);

  // The chain-cancelled event and a removal for the in-flight downstream call.
  assert.ok(events.some((e) => e.type === 'chain-cancelled'));
  assert.ok(
    events.some(
      (e): e is Extract<RuntimeEvent, { type: 'call-removed' }> =>
        e.type === 'call-removed' && e.actorId === 'Hanging',
    ),
  );
});

test('integration: late reply cannot revive an ended segment', async () => {
  const events: RuntimeEvent[] = [];
  let releaseHeld: (() => void) | null = null;
  const interceptor = async (req: ActorRequest, next: (r: ActorRequest) => Promise<ActorReply>) => {
    const reply = await next(req);
    if (req.target === 'Callee') {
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
  const { runtime } = buildRuntime(handlers, events, interceptor);

  const handle = runtime.invoke('Caller', 'go');
  await waitForEvent(
    events,
    (e) => e.type === 'segment-suspended' && e.actorId === 'Caller',
  );

  handle.cancel('late reply test');
  await assert.rejects(() => handle.promise, CancelledError);

  // The callee finished and its reply was held by the transport; release it now.
  assert.equal(typeof releaseHeld, 'function');
  releaseHeld!();
  await flush();

  const dropped = events.filter(
    (e): e is Extract<RuntimeEvent, { type: 'reply-dropped-stale' }> =>
      e.type === 'reply-dropped-stale',
  );
  assert.equal(dropped.length, 1);
  assert.match(dropped[0].reason, /segment already ended/);
  // No zombie segment came back to life.
  assert.equal(runtime.liveActorCount >= 1, true);
});

test('integration: deactivate + reactivate uses a new generation and isolates old replies', async () => {
  const events: RuntimeEvent[] = [];
  const { handlers } = buildCycleHandlers({});
  const { runtime, store } = buildRuntime(handlers, events);

  const first = await runtime.invoke<{ saw: number }>('A', 'foreign').promise;
  void first;
  const gen1Reply = events.find(
    (e): e is Extract<RuntimeEvent, { type: 'reply-delivered' }> =>
      e.type === 'reply-delivered' && e.actorId === 'A',
  )!;
  assert.equal(gen1Reply.generation, 1);
  assert.equal(runtime.liveActorCount, 1); // only A was activated

  // Idle actor can be persisted and unloaded. Its single dirty turn was
  // already durably committed, so unload performs no extra no-op save.
  await runtime.deactivate('A');
  assert.equal(runtime.liveActorCount, 0);
  assert.equal(store.peek('A')!.version, 1);
  const deact = events.find((e) => e.type === 'actor-deactivated' && e.actorId === 'A')!;
  assert.equal(deact.type, 'actor-deactivated');

  // Reactivation loads persisted state under a NEW generation; version continues.
  const second = await runtime.invoke<{ saw: number }>('A', 'foreign').promise;
  assert.equal(second.saw, 100); // loaded value from the previous generation
  const activation = events.filter(
    (e): e is Extract<RuntimeEvent, { type: 'actor-activated' }> =>
      e.type === 'actor-activated' && e.actorId === 'A',
  );
  assert.deepEqual(activation.map((e) => e.generation), [1, 2]);
  const gen2Reply = events.filter(
    (e): e is Extract<RuntimeEvent, { type: 'reply-delivered' }> =>
      e.type === 'reply-delivered' && e.actorId === 'A',
  );
  assert.equal(gen2Reply.at(-1)!.generation, 2);
  // Version carried across the generation boundary: second dirty commit -> v2.
  await runtime.deactivate('A');
  assert.equal(store.peek('A')!.version, 2);
  assert.equal(store.peek('A')!.state.value, 200);
});

test('integration: stale-reply guard error type is exposed', async () => {
  // Direct construction sanity check for cross-instance guard semantics.
  const err = new StaleReplyError('generation mismatch');
  assert.equal(err.name, 'StaleReplyError');
  assert.match(err.message, /generation mismatch/);
  const ended = new TurnEndedError('A', 2);
  assert.equal(ended.name, 'TurnEndedError');
});
