import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  DeadlineDispatcher,
  ManualClock,
  beginCall,
  normalizeProtocolCandidates,
  type DispatchOutcome,
  type SentOutcome,
  type UnsentOutcome,
} from '../src/index.ts';

function sent(outcome: DispatchOutcome): SentOutcome {
  assert.equal(outcome.status, 'sent', `expected a sent call, got ${outcome.status}`);
  return outcome as SentOutcome;
}

function unsent(outcome: DispatchOutcome): UnsentOutcome {
  assert.notEqual(outcome.status, 'sent');
  return outcome as UnsentOutcome;
}

function assertWithinRemaining(outcome: SentOutcome): void {
  assert.ok(
    outcome.budget.encodedNanos <= outcome.remainingNanos,
    `protocol ${outcome.protocol} encoded ${outcome.budget.encodedNanos}ns ` +
      `from ${outcome.remainingNanos}ns remaining`,
  );
  assert.equal(outcome.budget.encodedNanos + outcome.budget.lossNanos, outcome.remainingNanos);
}

describe('ordered candidate protocols at dequeue', () => {
  it('falls back from A to B when the queue hold leaves only 700µs', () => {
    const clock = new ManualClock(0n);
    const dispatcher = new DeadlineDispatcher({ clock });
    const root = beginCall({ budget: '2S', clock, root: true });

    // At enqueue a millisecond-granularity A budget would be fine; the call
    // prefers A but the transport may also use B.
    const call = dispatcher.submit({
      parent: root,
      protocols: ['A', 'B'],
      budget: '2S',
      label: 'fallback',
    });
    assert.deepEqual(call.protocols, ['A', 'B']);
    assert.equal(call.protocol, 'A', 'the first candidate is the primary protocol');

    // The transport holds the call until only 700µs remain: below protocol A's
    // 1ms floor, but exactly representable on protocol B.
    clock.advance(1_999_300_000n);
    assert.equal(call.scope.remainingNanos(), 700_000n);

    const outcome = sent(dispatcher.dispatch(call));
    // The first candidate is tried first; because A cannot encode 700µs it is
    // skipped, and B sends exactly the remaining 700_000ns.
    assert.equal(outcome.protocol, 'B');
    assert.equal(outcome.wire, '700000n');
    assert.equal(outcome.budget.encodedNanos, 700_000n);
    assert.equal(outcome.budget.lossNanos, 0n);
    assert.equal(outcome.remainingNanos, 700_000n);
    assert.equal(outcome.dispatchedAtNanos, 1_999_300_000n);
    assertWithinRemaining(outcome);
  });

  it('still reports insufficient when A is the only candidate', () => {
    const clock = new ManualClock(0n);
    const dispatcher = new DeadlineDispatcher({ clock });
    const root = beginCall({ budget: '1S', clock, root: true });
    const call = dispatcher.submit({ parent: root, protocol: 'A' });

    clock.advance(999_300_000n); // 700µs remain
    const outcome = unsent(dispatcher.dispatch(call));
    assert.equal(outcome.status, 'insufficient');
    assert.equal(outcome.protocol, 'A');
    assert.equal(outcome.remainingNanos, 700_000n);
    assert.equal(outcome.minimumNanos, 1_000_000n);
    assert.equal(call.outcome?.status, 'insufficient');
  });

  it('honours candidate order when every candidate could encode', () => {
    const clock = new ManualClock(0n);
    const dispatcher = new DeadlineDispatcher({ clock });
    const root = beginCall({ budget: '1S', clock, root: true });

    const bFirst = dispatcher.submit({ parent: root, protocols: ['B', 'A'], budget: '1S' });
    const aFirst = dispatcher.submit({ parent: root, protocols: ['A', 'B'], budget: '1S' });

    const bOutcome = sent(dispatcher.dispatch(bFirst));
    const aOutcome = sent(dispatcher.dispatch(aFirst));

    assert.equal(bOutcome.protocol, 'B');
    assert.equal(bOutcome.wire, '1000000u');
    assert.equal(aOutcome.protocol, 'A');
    assert.equal(aOutcome.wire, '1000');
  });

  it('never rounds a sub-millisecond remainder up to A’s 1ms floor', () => {
    const clock = new ManualClock(0n);
    const dispatcher = new DeadlineDispatcher({ clock });
    const root = beginCall({ budget: '1S', clock, root: true });

    // 1ns is representable on B and not on A.
    const call = dispatcher.submit({ parent: root, protocols: ['A', 'B'] });
    clock.advance(999_999_999n);

    const outcome = sent(dispatcher.dispatch(call));
    assert.equal(outcome.protocol, 'B');
    assert.equal(outcome.wire, '1n');
    assert.equal(outcome.budget.encodedNanos, 1n);
    assertWithinRemaining(outcome);
  });

  it('uses the dequeue clock reading and the original absolute deadline', () => {
    const clock = new ManualClock(1_000n);
    const dispatcher = new DeadlineDispatcher({ clock });
    const root = beginCall({ budget: '1S', clock, root: true }); // deadline 1_000_001_000
    const call = dispatcher.submit({ parent: root, protocols: ['A', 'B'] });

    clock.advance(900_000_000n); // now 900_001_000
    const outcome = sent(dispatcher.dispatch(call));

    // Remaining is computed from the deadline fixed at enqueue, not from any
    // budget captured earlier.
    assert.equal(outcome.remainingNanos, 100_000_000n);
    assert.equal(outcome.wire, '100');
    assert.equal(outcome.protocol, 'A');
    assert.equal(outcome.dispatchedAtNanos, 900_001_000n);
  });
});

describe('updating candidates while queued', () => {
  it('lets the transport switch to B before dequeue', () => {
    const clock = new ManualClock(0n);
    const dispatcher = new DeadlineDispatcher({ clock });
    const root = beginCall({ budget: '1S', clock, root: true });

    const call = dispatcher.submit({ parent: root, protocol: 'A', budget: '1S' });
    clock.advance(999_300_000n); // 700µs remain

    // The peer capability is only learned after enqueue.
    const updated = call.updateProtocols(['A', 'B']);
    assert.deepEqual(updated, ['A', 'B']);
    assert.deepEqual(call.protocols, ['A', 'B']);

    const outcome = sent(dispatcher.dispatch(call));
    assert.equal(outcome.protocol, 'B');
    assert.equal(outcome.wire, '700000n');
    assertWithinRemaining(outcome);
  });

  it('lets the transport narrow the choices back to A', () => {
    const clock = new ManualClock(0n);
    const dispatcher = new DeadlineDispatcher({ clock });
    const root = beginCall({ budget: '1S', clock, root: true });
    const call = dispatcher.submit({ parent: root, protocols: ['B', 'A'], budget: '1S' });

    call.updateProtocols(['A']);
    assert.deepEqual(call.protocols, ['A']);
    assert.equal(call.protocol, 'A', 'the primary protocol follows the new head');

    const outcome = sent(dispatcher.dispatch(call));
    assert.equal(outcome.protocol, 'A');
    assert.equal(outcome.wire, '1000');
  });

  it('rejects an empty or unknown candidate list', () => {
    const clock = new ManualClock(0n);
    const dispatcher = new DeadlineDispatcher({ clock });
    const root = beginCall({ budget: '1S', clock, root: true });
    const call = dispatcher.submit({ parent: root, protocol: 'A' });
    assert.throws(() => call.updateProtocols([]), TypeError);
    assert.throws(() => call.updateProtocols(['C' as never]), TypeError);
    // A rejected update leaves the previous candidates intact.
    assert.deepEqual(call.protocols, ['A']);
  });

  it('does not rewrite a settled call when candidates arrive late', () => {
    const clock = new ManualClock(0n);
    const dispatcher = new DeadlineDispatcher({ clock });
    const root = beginCall({ budget: '1S', clock, root: true });
    const call = dispatcher.submit({ parent: root, protocol: 'A' });

    clock.advance(999_300_000n);
    const first = unsent(dispatcher.dispatch(call));
    assert.equal(first.status, 'insufficient');

    const returned = call.updateProtocols(['A', 'B']);
    assert.deepEqual(returned, ['A'], 'a settled call keeps the candidates it used');
    assert.equal(call.outcome, first);
    assert.equal(call.status, 'insufficient');
  });
});

describe('candidate protocols with scope end', () => {
  it('sends nothing when the parent scope has ended after the same queue hold', () => {
    const clock = new ManualClock(0n);
    const dispatcher = new DeadlineDispatcher({ clock });
    const root = beginCall({ budget: '2S', clock, root: true });
    const call = dispatcher.submit({ parent: root, protocols: ['A', 'B'], budget: '2S' });

    // Same 1.9993s queue hold as the 700µs fallback case.
    clock.advance(1_999_300_000n);
    assert.equal(call.scope.remainingNanos(), 700_000n);

    // The parent request is cancelled while the child sits in the queue.
    root.cancel();
    assert.equal(call.status, 'cancelled');
    assert.equal(dispatcher.pending.length, 0);

    // B could have encoded 700µs, but an ended scope is never sent.
    const outcome = unsent(dispatcher.dispatch(call));
    assert.equal(outcome.status, 'cancelled');
    assert.equal(outcome.endState?.reason, 'cancelled');
    assert.equal(call.outcome?.status, 'cancelled');
    assert.equal(call.outcome?.status === 'sent', false);
  });

  it('expires a candidate call that outlives its deadline, without sending', () => {
    const clock = new ManualClock(0n);
    const dispatcher = new DeadlineDispatcher({ clock });
    const root = beginCall({ budget: '1S', clock, root: true });
    const call = dispatcher.submit({ parent: root, protocols: ['A', 'B'] });

    clock.advance(1_000_000_000n);
    const outcome = unsent(dispatcher.dispatch(call));
    assert.equal(outcome.status, 'expired');
    assert.equal(outcome.remainingNanos, 0n);
    assert.equal(call.scope.ended, true);
    assert.equal(call.outcome?.status, 'expired');
  });
});

describe('repeated dequeue of a settled candidate call', () => {
  it('returns the same sent decision on a duplicate notification', () => {
    const clock = new ManualClock(0n);
    const dispatcher = new DeadlineDispatcher({ clock });
    const root = beginCall({ budget: '1S', clock, root: true });
    const call = dispatcher.submit({ parent: root, protocols: ['A', 'B'] });

    clock.advance(999_300_000n);
    const first = sent(dispatcher.dispatch(call));
    assert.equal(first.protocol, 'B');

    clock.advance(500_000n);
    const second = dispatcher.dispatch(call);
    assert.equal(second, first, 'the settled outcome is stable');
    assert.equal((second as SentOutcome).wire, '700000n');
  });

  it('returns the same cancelled decision on a duplicate notification', () => {
    const clock = new ManualClock(0n);
    const dispatcher = new DeadlineDispatcher({ clock });
    const root = beginCall({ budget: '1S', clock, root: true });
    const call = dispatcher.submit({ parent: root, protocols: ['A', 'B'] });

    root.cancel();
    const first = dispatcher.dispatch(call);
    assert.equal(first.status, 'cancelled');
    const second = dispatcher.dispatch(call);
    assert.equal(second, first);
  });
});

describe('candidate list normalisation', () => {
  it('de-duplicates while keeping the earliest position', () => {
    assert.deepEqual(normalizeProtocolCandidates(['B', 'A', 'B']), ['B', 'A']);
    assert.deepEqual(normalizeProtocolCandidates(['A']), ['A']);
  });

  it('rejects empty and unknown candidates', () => {
    assert.throws(() => normalizeProtocolCandidates([]), TypeError);
    assert.throws(() => normalizeProtocolCandidates(['X' as never]), TypeError);
  });

  it('requires exactly one of protocol or protocols at submit time', () => {
    const clock = new ManualClock(0n);
    const dispatcher = new DeadlineDispatcher({ clock });
    const root = beginCall({ budget: '1S', clock, root: true });
    assert.throws(() => dispatcher.submit({ parent: root }), TypeError);
    assert.throws(
      () => dispatcher.submit({ parent: root, protocol: 'A', protocols: ['A', 'B'] }),
      TypeError,
    );
  });
});
