import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ActorCellScheduler, type Segment, type Suspension } from '../src/scheduler.ts';
import { TurnEndedError, CancelledError } from '../src/errors.ts';
import { ContextImpl, type ContextHooks } from '../src/context.ts';
import { Gate } from './helpers.ts';

/** Minimal hooks for unit-testing turn binding without reminder support. */
const noReminderHooks = (): ContextHooks => ({
  now: () => 0,
  remindersSupported: () => false,
  currentReminders: () => [],
  onScheduled: () => undefined,
  onCancelled: () => undefined,
});

function makeSegment(
  id: string,
  chainId: string,
  callId: string,
  parentCallId: string | null = null,
  cancelledRef: { value: boolean } = { value: false },
): Segment {
  return {
    id,
    actorId: 'X',
    chainId,
    callId,
    parentCallId,
    generation: 1,
    isCancelled: () => cancelledRef.value,
  };
}

const sameChainDescendant = (s: Segment, susp: Suspension): boolean =>
  s.chainId === susp.chainId;

test('scheduler: grants turns serially, foreign chains queue while suspended', async () => {
  const sch = new ActorCellScheduler('X', 1);
  const root = makeSegment('seg-root', 'chain-1', 'call-1');
  const t1 = await sch.acquire(root, sameChainDescendant);
  assert.equal(t1.seq, 1);
  assert.equal(sch.currentTurnSeq, 1);

  sch.suspend(root, 'call-down');
  sch.release(sameChainDescendant);
  assert.equal(sch.debugState().holder, null);
  assert.deepEqual(sch.debugState().suspended, ['seg-root']);

  // A foreign chain cannot enter while the suspension is active.
  const foreign = makeSegment('seg-foreign', 'chain-2', 'call-2');
  let queuedGrant: ReturnType<typeof sch.acquire> | null = sch.acquire(
    foreign,
    sameChainDescendant,
  );
  await Promise.resolve();
  assert.equal(sch.debugState().queued.length, 1);
  assert.equal(sch.debugState().queued[0].chainId, 'chain-2');

  // Descendant on the SAME chain re-enters immediately.
  const child = makeSegment('seg-child', 'chain-1', 'call-3', 'call-down');
  const childTurn = await sch.acquire(child, sameChainDescendant);
  assert.equal(childTurn.seq, 2);
  assert.equal(sch.debugState().holder, 'seg-child');
  sch.release(sameChainDescendant);

  // Foreign waiter still blocked: suspension remains and it is not a descendant.
  assert.equal(sch.debugState().holder, null);
  assert.equal(sch.debugState().queued.length, 1);

  // Root resumes with priority once its reply returns.
  const t2 = await sch.acquireResume(root);
  assert.equal(t2.seq, 3);
  assert.equal(t2.segmentId, 'seg-root');
  sch.release(sameChainDescendant);

  // Now the foreign waiter is granted.
  await queuedGrant;
  queuedGrant = null;
  assert.equal(sch.debugState().holder, 'seg-foreign');
  sch.release(sameChainDescendant);
  assert.equal(sch.isIdle, true);
});

test('scheduler: purgeCancelledWaiters removes only the cancelled chain', async () => {
  const sch = new ActorCellScheduler('X', 1);
  const root = makeSegment('seg-root', 'chain-1', 'call-1');
  await sch.acquire(root, sameChainDescendant);
  sch.suspend(root, 'down');
  sch.release(sameChainDescendant);

  const cancelA = { value: false };
  const cancelB = { value: false };
  const w1 = makeSegment('seg-a', 'chain-A', 'call-a', null, cancelA);
  const w2 = makeSegment('seg-b', 'chain-B', 'call-b', null, cancelB);
  const p1 = sch.acquire(w1, sameChainDescendant);
  const p2 = sch.acquire(w2, sameChainDescendant);
  assert.equal(sch.debugState().queued.length, 2);

  cancelA.value = true;
  const removed = sch.purgeCancelledWaiters(
    'test cancel',
    (r) => new CancelledError(r),
  );
  assert.equal(removed, 1);
  await assert.rejects(p1, (err: unknown) => err instanceof CancelledError);

  // Cancelling the suspension unblocks the surviving foreign waiter.
  sch.cancelSuspension('seg-root');
  const turn = await p2;
  assert.equal(turn.segmentId, 'seg-b');
  sch.release(sameChainDescendant);
});

test('context: state access throws TurnEndedError once the turn is committed', async () => {
  const gate = new Gate();
  const ctx = new ContextImpl(
    'A',
    'chain-1',
    'call-1',
    1,
    () => false,
    async () => {
      gate.open();
      return 'ok';
    },
    noReminderHooks(),
  );

  const sch = new ActorCellScheduler('A', 1);
  const turn = await sch.acquire(
    makeSegment('seg', 'chain-1', 'call-1'),
    sameChainDescendant,
  );
  ctx.bindTurn({ turn, working: { value: 1 }, dirty: false, live: true, reminders: null });

  assert.equal(ctx.getState().value, 1);
  ctx.patchState({ value: 2 });
  assert.equal(ctx.getState().value, 2);
  assert.equal(ctx.turnSeq, 1);

  // Simulate the runtime invalidating the binding at the turn boundary.
  ctx.bindTurn(null);
  assert.throws(() => ctx.getState(), TurnEndedError);
  assert.throws(() => ctx.setState({ value: 3 }), TurnEndedError);
  assert.throws(() => ctx.patchState({ value: 3 }), TurnEndedError);
  assert.throws(() => ctx.turnSeq, TurnEndedError);

  // A new turn rebinds the same context object and access works again.
  const sch2 = new ActorCellScheduler('A', 1);
  const turn2 = await sch2.acquire(
    makeSegment('seg', 'chain-1', 'call-1'),
    sameChainDescendant,
  );
  ctx.bindTurn({ turn: turn2, working: { value: 20 }, dirty: false, live: true, reminders: null });
  assert.equal(ctx.turnSeq, 1);
  assert.equal(ctx.getState().value, 20);
  ctx.close();
  assert.throws(() => ctx.getState(), TurnEndedError);
});

test('context: throwIfCancelled reflects the propagated flag', () => {
  const flag = { value: false };
  const ctx = new ContextImpl(
    'A',
    'chain-1',
    'call-1',
    1,
    () => flag.value,
    async () => undefined,
    noReminderHooks(),
  );
  const sch = new ActorCellScheduler('A', 1);
  ctx.bindTurn({
    turn: { actorId: 'A', segmentId: 's', seq: 1, chainId: 'chain-1', callId: 'c' } as never,
    working: {},
    dirty: false,
    live: true,
    reminders: null,
  });
  assert.equal(ctx.cancelled, false);
  ctx.throwIfCancelled();
  flag.value = true;
  assert.equal(ctx.cancelled, true);
  assert.throws(() => ctx.throwIfCancelled(), CancelledError);
  void sch;
});
