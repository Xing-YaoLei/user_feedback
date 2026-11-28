import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  Kernel,
  ManualScheduler,
  type Diagnostic,
  type OperationHandle,
  type SelectOutcome,
} from '../src/index.ts';

/** Observe an operation's outcomes synchronously, as they are delivered. */
function track(handle: OperationHandle): SelectOutcome[] {
  const outcomes: SelectOutcome[] = [];
  handle.onSettled((outcome) => outcomes.push(outcome));
  return outcomes;
}

test('zero-buffer rendezvous: send and receive complete only when paired', async () => {
  const kernel = new Kernel();
  const ch = kernel.channel<string>();

  const send = ch.send('hello');
  const sendOutcomes = track(send);
  assert.equal(sendOutcomes.length, 0, 'send must not complete without a receiver');
  await Promise.resolve();
  assert.equal(sendOutcomes.length, 0, 'send must still wait after microtasks drain');

  const recv = ch.recv();
  const recvOutcomes = track(recv);
  assert.deepEqual(sendOutcomes, [{ status: 'committed', branchIndex: 0 }]);
  assert.deepEqual(recvOutcomes, [{ status: 'committed', branchIndex: 0, value: 'hello' }]);
  assert.deepEqual(await send.promise, { status: 'committed', branchIndex: 0 });
  assert.deepEqual(await recv.promise, { status: 'committed', branchIndex: 0, value: 'hello' });
  assert.equal(kernel.pendingOperationCount, 0);
  assert.equal(kernel.liveBranchCount, 0);

  // Symmetric case: a receive also waits for a sender.
  const ch2 = kernel.channel<number>();
  const recv2 = ch2.recv();
  const recv2Outcomes = track(recv2);
  assert.equal(recv2Outcomes.length, 0, 'receive must not complete without a sender');
  const send2 = ch2.send(42);
  assert.deepEqual(recv2Outcomes, [{ status: 'committed', branchIndex: 0, value: 42 }]);
  assert.deepEqual(track(send2), [{ status: 'committed', branchIndex: 0 }]);
});

test('send payload is snapshotted at registration time', () => {
  const kernel = new Kernel();
  const ch = kernel.channel<{ n: number }>();

  const payload = { n: 1 };
  ch.send(payload);
  payload.n = 999; // mutate after registration, before the match

  const recv = ch.recv();
  const [outcome] = track(recv);
  assert.equal(outcome.status, 'committed');
  assert.deepEqual(outcome.value, { n: 1 }, 'receiver must see the registration-time snapshot');
  assert.notEqual(outcome.value, payload, 'snapshot must not alias the sender object');
});

test('pairing prefers the smallest registration numbers', () => {
  const kernel = new Kernel();
  const ch = kernel.channel<string>();

  const r1 = ch.recv(); // seq 1
  const r2 = ch.recv(); // seq 2
  const r1Outcomes = track(r1);
  const r2Outcomes = track(r2);

  const send = ch.send('v'); // seq 3: pairs (1,3) beat (2,3)
  assert.deepEqual(r1Outcomes, [{ status: 'committed', branchIndex: 0, value: 'v' }]);
  assert.equal(r2Outcomes.length, 0, 'later receiver must keep waiting');
  assert.deepEqual(track(send), [{ status: 'committed', branchIndex: 0 }]);

  assert.equal(r2.cancel(), true);
  assert.deepEqual(r2Outcomes, [{ status: 'cancelled' }]);
  assert.equal(kernel.pendingOperationCount, 0);
});

test('branch indices break ties, earlier operation first', () => {
  const kernel = new Kernel();
  const chA = kernel.channel<string>();
  const chB = kernel.channel<string>();

  const op1 = kernel.select([
    { kind: 'recv', channel: chA }, // branch 0
    { kind: 'recv', channel: chB }, // branch 1
  ]);
  const op2 = kernel.select([
    { kind: 'send', channel: chA, payload: 'a' }, // branch 0
    { kind: 'send', channel: chB, payload: 'b' }, // branch 1
  ]);
  // Feasible pair keys: chA = (1,2,0,0), chB = (1,2,1,1) -> chA wins.
  const o1 = track(op1);
  const o2 = track(op2);
  assert.deepEqual(o1, [{ status: 'committed', branchIndex: 0, value: 'a' }]);
  assert.deepEqual(o2, [{ status: 'committed', branchIndex: 0 }]);

  // op2's losing send on chB must have been withdrawn: no ghost remains.
  const probe = chB.recv();
  const probeOutcomes = track(probe);
  assert.equal(probeOutcomes.length, 0, 'withdrawn losing branch must not deliver later');
  probe.cancel();
  assert.equal(kernel.liveBranchCount, 0);
});

test('crossing selects compete with an independent receiver', async () => {
  const diagnostics: Diagnostic[] = [];
  const kernel = new Kernel({ onDiagnostic: (d) => diagnostics.push(d) });
  const chA = kernel.channel<string>();
  const chB = kernel.channel<string>();

  // Two crossing selects: each could send on one channel or receive on the other.
  const s1 = kernel.select([
    { kind: 'send', channel: chA, payload: 'X' }, // branch 0
    { kind: 'recv', channel: chB }, // branch 1
  ]); // seq 1
  const s2 = kernel.select([
    { kind: 'recv', channel: chA }, // branch 0
    { kind: 'send', channel: chB, payload: 'Y' }, // branch 1
  ]); // seq 2
  const independent = chA.recv(); // seq 3

  const o1 = track(s1);
  const o2 = track(s2);
  const oi = track(independent);

  // Feasible pair keys:
  //   s1.b0 x s2.b0 = (1,2,0,0)   s1.b1 x s2.b1 = (1,2,1,1)   s1.b0 x independent = (1,3,0,0)
  // The foremost pair is s1.b0 x s2.b0: s1 sends X to s2 on chA.
  assert.deepEqual(o1, [{ status: 'committed', branchIndex: 0 }]);
  assert.deepEqual(o2, [{ status: 'committed', branchIndex: 0, value: 'X' }]);
  assert.equal(oi.length, 0, 'independent receiver lost the race and stays pending');
  assert.equal(kernel.pendingOperationCount, 1);

  // Both parties of the pair learned one consistent decision, exactly once.
  assert.deepEqual(await s1.promise, { status: 'committed', branchIndex: 0 });
  assert.deepEqual(await s2.promise, { status: 'committed', branchIndex: 0, value: 'X' });

  // s2's losing send branch on chB was withdrawn: no ghost send remains.
  const probeB = chB.recv();
  assert.equal(track(probeB).length, 0, 'losing send branch must not be matchable');
  probeB.cancel();

  // Cancelling the losing independent receiver withdraws it cleanly.
  assert.equal(independent.cancel(), true);
  assert.deepEqual(oi, [{ status: 'cancelled' }]);
  assert.equal(independent.cancel(), false, 'double cancel is a no-op');
  assert.equal(kernel.pendingOperationCount, 0);
  assert.equal(kernel.liveBranchCount, 0);

  // No operation ever obtained two results.
  assert.equal(o1.length, 1);
  assert.equal(o2.length, 1);
  assert.equal(oi.length, 1);
  assert.deepEqual(diagnostics, []);
});

test('registration order decides which select wins the race', () => {
  const kernel = new Kernel();
  const chA = kernel.channel<string>();
  const chB = kernel.channel<string>();

  const s1 = kernel.select([
    { kind: 'send', channel: chA, payload: 'X' },
    { kind: 'recv', channel: chB },
  ]); // seq 1
  const independent = chA.recv(); // seq 2: registered before s2 this time
  const s2 = kernel.select([
    { kind: 'recv', channel: chA },
    { kind: 'send', channel: chB, payload: 'Y' },
  ]); // seq 3

  // Pair keys: s1.b0 x independent = (1,2,0,0) beats s1.b0 x s2.b0 = (1,3,0,0).
  assert.deepEqual(track(s1), [{ status: 'committed', branchIndex: 0 }]);
  assert.deepEqual(track(independent), [{ status: 'committed', branchIndex: 0, value: 'X' }]);
  assert.equal(track(s2).length, 0, 's2 stays pending with both branches');

  // s2's branches are still live: a receive on chB pairs with its send branch.
  const recvB = chB.recv();
  assert.deepEqual(track(recvB), [{ status: 'committed', branchIndex: 0, value: 'Y' }]);
  assert.deepEqual(track(s2), [{ status: 'committed', branchIndex: 1 }]);
  assert.equal(kernel.pendingOperationCount, 0);
});

test('two branches of the same select never pair with each other', () => {
  const kernel = new Kernel();
  const ch = kernel.channel<string>();

  const selfish = kernel.select([
    { kind: 'send', channel: ch, payload: 'self' }, // branch 0
    { kind: 'recv', channel: ch }, // branch 1
  ]);
  const selfishOutcomes = track(selfish);
  assert.equal(selfishOutcomes.length, 0, 'a select must not match its own branches');
  assert.equal(kernel.liveBranchCount, 2);

  // An external receiver pairs with the send branch instead.
  const external = ch.recv();
  assert.deepEqual(track(external), [{ status: 'committed', branchIndex: 0, value: 'self' }]);
  assert.deepEqual(selfishOutcomes, [{ status: 'committed', branchIndex: 0 }]);
  assert.equal(kernel.liveBranchCount, 0);
});

test('cancel withdraws the whole operation and leaves no ghost sends', () => {
  const kernel = new Kernel();
  const chA = kernel.channel<string>();
  const chB = kernel.channel<string>();

  const op = kernel.select([
    { kind: 'send', channel: chA, payload: 'a' },
    { kind: 'send', channel: chB, payload: 'b' },
  ]);
  const outcomes = track(op);
  assert.equal(kernel.liveBranchCount, 2);

  assert.equal(op.cancel(), true);
  assert.deepEqual(outcomes, [{ status: 'cancelled' }]);
  assert.equal(op.cancel(), false, 'cancelling twice is a no-op');
  assert.equal(kernel.liveBranchCount, 0, 'every branch of the operation is withdrawn');

  // Neither branch may deliver after cancellation.
  const recvA = chA.recv();
  const recvB = chB.recv();
  assert.equal(track(recvA).length, 0, 'cancelled send on chA must not match');
  assert.equal(track(recvB).length, 0, 'cancelled send on chB must not match');
  recvA.cancel();
  recvB.cancel();
  assert.equal(kernel.pendingOperationCount, 0);
});

test('deadline withdraws the whole unmatched operation', () => {
  const scheduler = new ManualScheduler();
  const kernel = new Kernel({ scheduler });
  const ch = kernel.channel<string>();

  const send = ch.send('x', { deadline: 100 });
  const sendOutcomes = track(send);
  scheduler.advanceTo(99);
  assert.equal(sendOutcomes.length, 0, 'not yet due');
  scheduler.advanceTo(100);
  assert.deepEqual(sendOutcomes, [{ status: 'deadline' }]);
  assert.equal(kernel.liveBranchCount, 0, 'expired operation leaves no branch behind');

  const recv = ch.recv();
  assert.equal(track(recv).length, 0, 'expired send must not match later');
  recv.cancel();

  // A committed operation is not disturbed when its deadline later passes.
  const send2 = ch.send('y', { deadline: 200 });
  const send2Outcomes = track(send2);
  const recv2 = ch.recv();
  assert.deepEqual(track(recv2), [{ status: 'committed', branchIndex: 0, value: 'y' }]);
  scheduler.advanceTo(500);
  assert.deepEqual(send2Outcomes, [{ status: 'committed', branchIndex: 0 }]);
  assert.equal(send2Outcomes.length, 1, 'deadline after commit must not re-notify');
  assert.equal(scheduler.pendingTimerCount, 0, 'commit cancels the deadline timer');
});

test('closing a channel fails only its own branches', () => {
  const kernel = new Kernel();
  const chA = kernel.channel<string>();
  const chB = kernel.channel<string>();

  const op = kernel.select([
    { kind: 'recv', channel: chA }, // branch 0
    { kind: 'recv', channel: chB }, // branch 1
  ]);
  const outcomes = track(op);

  chA.close();
  assert.equal(outcomes.length, 0, 'select survives while another branch is matchable');
  assert.equal(kernel.pendingOperationCount, 1);

  const sendB = chB.send('hello');
  assert.deepEqual(outcomes, [{ status: 'committed', branchIndex: 1, value: 'hello' }]);
  assert.deepEqual(track(sendB), [{ status: 'committed', branchIndex: 0 }]);
});

test('select ends only when every branch has failed', () => {
  const kernel = new Kernel();
  const chA = kernel.channel<string>();
  const chB = kernel.channel<string>();

  const op = kernel.select([
    { kind: 'recv', channel: chA },
    { kind: 'recv', channel: chA }, // two branches on the same channel
    { kind: 'recv', channel: chB },
  ]);
  const outcomes = track(op);

  chA.close();
  assert.equal(outcomes.length, 0, 'one surviving branch keeps the select alive');
  chB.close();
  assert.deepEqual(outcomes, [
    { status: 'failed', reason: 'all-branches-closed' },
  ], 'the select fails exactly once when its last branch dies');
  assert.equal(kernel.pendingOperationCount, 0);
});

test('single-branch operations fail on close; closed channels reject new operations', () => {
  const kernel = new Kernel();
  const ch = kernel.channel<string>();
  const other = kernel.channel<string>();

  const waiting = ch.recv();
  const waitingOutcomes = track(waiting);
  ch.close();
  assert.deepEqual(waitingOutcomes, [{ status: 'failed', reason: 'all-branches-closed' }]);

  ch.close(); // closing twice is a no-op

  const send = ch.send('x');
  assert.deepEqual(track(send), [
    { status: 'failed', reason: 'all-branches-closed' },
  ], 'new send on a closed channel fails immediately');
  const recv = ch.recv();
  assert.deepEqual(track(recv), [
    { status: 'failed', reason: 'all-branches-closed' },
  ], 'new receive on a closed channel fails immediately');

  // Other channels are unaffected.
  const sendOther = other.send('ok');
  assert.equal(track(sendOther).length, 0);
  const recvOther = other.recv();
  assert.deepEqual(track(recvOther), [{ status: 'committed', branchIndex: 0, value: 'ok' }]);
});

test('notifications may synchronously register new operations', () => {
  const kernel = new Kernel();
  const chA = kernel.channel<string>();
  const chB = kernel.channel<string>();

  const queuedSend = chB.send('queued'); // seq 1, stays pending
  const events: string[] = [];
  queuedSend.onSettled(() => events.push('queuedSend'));

  const sendA = chA.send('go'); // seq 2
  sendA.onSettled(() => {
    events.push('sendA');
    // Synchronously register a new operation from inside the notification.
    const chained = chB.recv(); // seq 4
    chained.onSettled((outcome) => {
      events.push('chained');
      assert.deepEqual(outcome, { status: 'committed', branchIndex: 0, value: 'queued' });
    });
  });

  const recvA = chA.recv(); // seq 3: commits with sendA
  recvA.onSettled(() => events.push('recvA'));

  // sendA's notification registered `chained`, which matched the queued send
  // inside the same settle cycle, before recvA was notified.
  assert.deepEqual(events, ['sendA', 'queuedSend', 'chained', 'recvA']);
  assert.equal(kernel.pendingOperationCount, 0);
  assert.equal(kernel.liveBranchCount, 0);
});

test('listener exceptions become diagnostics and never block the commit', async () => {
  const diagnostics: Diagnostic[] = [];
  const kernel = new Kernel({ onDiagnostic: (d) => diagnostics.push(d) });
  const ch = kernel.channel<string>();

  const send = ch.send('v');
  send.onSettled(() => {
    throw new Error('boom');
  });
  send.onSettled(() => {
    throw new Error('crash');
  });

  const recv = ch.recv();
  const recvOutcomes = track(recv);

  // The peer is notified and the committed payload is not rolled back.
  assert.deepEqual(recvOutcomes, [{ status: 'committed', branchIndex: 0, value: 'v' }]);
  assert.deepEqual(await send.promise, { status: 'committed', branchIndex: 0 });
  assert.deepEqual(await recv.promise, { status: 'committed', branchIndex: 0, value: 'v' });

  assert.equal(diagnostics.length, 2);
  assert.deepEqual(
    diagnostics.map((d) => [d.kind, d.opId, (d.error as Error).message]),
    [
      ['notify-error', send.id, 'boom'],
      ['notify-error', send.id, 'crash'],
    ],
  );
  assert.equal(kernel.pendingOperationCount, 0);
});

test('an operation settles exactly once', () => {
  const scheduler = new ManualScheduler();
  const kernel = new Kernel({ scheduler });
  const ch = kernel.channel<string>();

  const send = ch.send('v', { deadline: 100 });
  const recv = ch.recv();
  const sendOutcomes = track(send);
  const recvOutcomes = track(recv);

  assert.equal(send.cancel(), false, 'a committed operation cannot be cancelled');
  scheduler.advanceTo(1000);
  assert.equal(sendOutcomes.length, 1, 'no second outcome from cancel or deadline');
  assert.equal(recvOutcomes.length, 1);
});

test('select requires at least one branch', () => {
  const kernel = new Kernel();
  assert.throws(() => kernel.select([]), TypeError);
});
