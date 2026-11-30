import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_GROUP, DeadlineScheduler } from '../src/index.ts';
import type { DeadlineHandle } from '../src/index.ts';

const GROUP_A = 'alpha';
const GROUP_B = 'beta';

/**
 * A scheduling harness that records the observed `(rpcId, group, firedAt)` for
 * every callback.  Deadlines are expressed relative to the current clock to keep
 * scenarios easy to read.
 */
function recorder() {
  const log: Array<{ rpcId: string; group: string; at: bigint }> = [];
  return {
    log,
    callback(scheduler: DeadlineScheduler, rpcId: string) {
      return (handle: DeadlineHandle) => {
        log.push({ rpcId, group: handle.group, at: scheduler.now() });
      };
    },
    ids(): string[] {
      return log.map((entry) => entry.rpcId);
    },
    summary(): Array<[string, string, string]> {
      return log.map((entry) => [entry.rpcId, entry.group, entry.at.toString()]);
    },
  };
}

describe('pausing from inside a callback', () => {
  it('lets a callback pause its own group mid-advance without stopping other groups', () => {
    const scheduler = new DeadlineScheduler({ now: 0n });
    const rec = recorder();

    // Two beta timers and one alpha timer are all due within this advance.
    scheduler.register('b1', 10n, () => {
      rec.log.push({ rpcId: 'b1', group: GROUP_B, at: scheduler.now() });
      scheduler.pauseGroup(GROUP_B); // freeze the rest of beta
    }, GROUP_B);
    scheduler.register('b2', 20n, rec.callback(scheduler, 'b2'), GROUP_B);
    scheduler.register('b3', 30n, rec.callback(scheduler, 'b3'), GROUP_B);
    scheduler.register('a1', 40n, rec.callback(scheduler, 'a1'), GROUP_A);

    scheduler.advance({ target: 100n });
    assert.deepEqual(rec.summary(), [
      ['b1', GROUP_B, '10'],
      ['a1', GROUP_A, '40'],
    ]);
    assert.equal(scheduler.parkedCount(GROUP_B), 2, 'b2/b3 are frozen, not lost');
    assert.equal(scheduler.activeCount(), 2);

    scheduler.resumeGroup(GROUP_B);
    scheduler.advance({ target: 1000n });
    // b2/b3 froze at t=10 with 10ns and 20ns remaining, resumed at t=100.
    assert.deepEqual(rec.summary(), [
      ['b1', GROUP_B, '10'],
      ['a1', GROUP_A, '40'],
      ['b2', GROUP_B, '110'],
      ['b3', GROUP_B, '120'],
    ]);
  });

  it('folds a resume that happens later in the same advance into that advance', () => {
    const scheduler = new DeadlineScheduler({ now: 0n });
    const rec = recorder();

    scheduler.register('b1', 15n, rec.callback(scheduler, 'b1'), GROUP_B);

    // a1 pauses beta at t=10, a2 resumes it at t=40 — within the same advance.
    scheduler.register('a1', 10n, () => {
      rec.log.push({ rpcId: 'a1', group: GROUP_A, at: scheduler.now() });
      scheduler.pauseGroup(GROUP_B);
    }, GROUP_A);
    scheduler.register('a2', 40n, () => {
      rec.log.push({ rpcId: 'a2', group: GROUP_A, at: scheduler.now() });
      scheduler.resumeGroup(GROUP_B);
    }, GROUP_A);

    scheduler.advance({ target: 100n });
    // b1 froze at t=10 with 5ns left, resumed at t=40 => due at t=45.
    assert.deepEqual(rec.summary(), [
      ['a1', GROUP_A, '10'],
      ['a2', GROUP_A, '40'],
      ['b1', GROUP_B, '45'],
    ]);
  });
});

describe('group tagging', () => {
  it('defaults registrations to the default group and exposes the group on the handle', () => {
    const scheduler = new DeadlineScheduler();
    const handle = scheduler.register('r', 1n, () => {});
    assert.equal(handle.group, DEFAULT_GROUP);
    assert.equal(scheduler.isGroupPaused(DEFAULT_GROUP), false);
  });

  it('carries the group on expiry, cancellation and timeout records', () => {
    const scheduler = new DeadlineScheduler();
    scheduler.register('ok', 5n, () => {}, GROUP_A);
    scheduler.register('boom', 6n, () => {
      throw new Error('x');
    }, GROUP_B);
    const toCancel = scheduler.register('gone', 7n, () => {}, GROUP_A);
    scheduler.cancel(toCancel);
    scheduler.advance({ target: 10n });

    assert.deepEqual(
      scheduler.expiries().map((e) => [e.rpcId, e.group]),
      [
        ['ok', GROUP_A],
        ['boom', GROUP_B],
      ],
    );
    assert.deepEqual(
      scheduler.cancellations().map((c) => [c.rpcId, c.group]),
      [['gone', GROUP_A]],
    );
    assert.deepEqual(
      scheduler.timeouts().map((t) => [t.rpcId, t.group]),
      [['boom', GROUP_B]],
    );
  });

  it('rejects empty group ids', () => {
    const scheduler = new DeadlineScheduler();
    assert.throws(() => scheduler.register('r', 1n, () => {}, ''), TypeError);
    assert.throws(() => scheduler.pauseGroup(''), TypeError);
    assert.throws(() => scheduler.resumeGroup(''), TypeError);
  });
});

describe('pausing one group freezes only that group', () => {
  it('lets other groups keep firing while the paused group cannot', () => {
    const scheduler = new DeadlineScheduler({ now: 0n });
    const rec = recorder();
    scheduler.register('b1', 50n, rec.callback(scheduler, 'b1'), GROUP_B);
    scheduler.register('b2', 60n, rec.callback(scheduler, 'b2'), GROUP_B);
    scheduler.register('a1', 10n, rec.callback(scheduler, 'a1'), GROUP_A);
    scheduler.register('a2', 90n, rec.callback(scheduler, 'a2'), GROUP_A);

    assert.equal(scheduler.pauseGroup(GROUP_B), 2);
    assert.equal(scheduler.isGroupPaused(GROUP_B), true);

    scheduler.advance({ target: 100n });
    assert.deepEqual(rec.ids(), ['a1', 'a2']);
    assert.equal(scheduler.now(), 100n);

    // The paused group's registrations are still active, just parked.
    assert.equal(scheduler.activeCount(), 2);
    assert.equal(scheduler.indexSize(), 0, 'parked nodes must leave the index');
    assert.equal(scheduler.parkedCount(GROUP_B), 2);
    assert.equal(scheduler.groupState(GROUP_B).paused, true);
  });

  it('does not fire a paused registration even across its original deadline', () => {
    const scheduler = new DeadlineScheduler({ now: 0n });
    let fired = 0;
    const handle = scheduler.register('b', 50n, () => fired++, GROUP_B);
    scheduler.pauseGroup(GROUP_B);
    scheduler.advance({ target: 10_000n });
    assert.equal(fired, 0);
    assert.equal(scheduler.isActive(handle), true);
  });

  it('is a no-op to pause twice or resume a running group', () => {
    const scheduler = new DeadlineScheduler();
    scheduler.register('b', 5n, () => {}, GROUP_B);
    assert.equal(scheduler.pauseGroup(GROUP_B), 1);
    assert.equal(scheduler.pauseGroup(GROUP_B), 0);
    assert.equal(scheduler.resumeGroup('never-paused'), 0);
  });
});

describe('remaining time across pause and resume', () => {
  it('saves remaining nanoseconds at the pause clock and re-arms from the resume clock', () => {
    const scheduler = new DeadlineScheduler({ now: 0n });
    const rec = recorder();
    const b1 = scheduler.register('b1', 50n, rec.callback(scheduler, 'b1'), GROUP_B);
    const b2 = scheduler.register('b2', 60n, rec.callback(scheduler, 'b2'), GROUP_B);

    scheduler.advance({ target: 10n });
    assert.equal(scheduler.pauseGroup(GROUP_B), 2);
    assert.equal(scheduler.remainingOf(b1), 40n);
    assert.equal(scheduler.remainingOf(b2), 50n);

    // Real time keeps moving for other groups; resume from t=90.
    scheduler.advance({ target: 90n });
    assert.equal(scheduler.resumeGroup(GROUP_B), 2);
    assert.equal(scheduler.deadlineOf(b1), 130n);
    assert.equal(scheduler.deadlineOf(b2), 140n);

    scheduler.advance({ target: 200n });
    assert.deepEqual(rec.summary(), [
      ['b1', GROUP_B, '130'],
      ['b2', GROUP_B, '140'],
    ]);
  });

  it('clamps a deadline that already passed at pause to zero remaining', () => {
    const scheduler = new DeadlineScheduler({ now: 0n });
    // Register an already-due registration without advancing.
    const handle = scheduler.register('b', 0n, () => {}, GROUP_B);
    scheduler.pauseGroup(GROUP_B);
    assert.equal(scheduler.remainingOf(handle), 0n);
    scheduler.advance({ target: 25n });
    scheduler.resumeGroup(GROUP_B);
    assert.equal(scheduler.deadlineOf(handle), 25n, 're-armed from the resume clock');
  });

  it('preserves registration order for ties created by resume', () => {
    const scheduler = new DeadlineScheduler({ now: 0n });
    const order: string[] = [];
    // Register in a deliberately non-sorted id order but the same deadline.
    for (const id of ['c', 'a', 'b']) {
      scheduler.register(id, 40n, (h) => order.push(h.rpcId), GROUP_B);
    }
    scheduler.pauseGroup(GROUP_B);
    scheduler.advance({ target: 30n });
    scheduler.resumeGroup(GROUP_B);
    scheduler.advance({ target: 1000n });
    assert.deepEqual(order, ['c', 'a', 'b'], 'ties keep the original registration sequence');
  });
});

describe('mutating a paused group', () => {
  it('cancels a registration while its group is paused', () => {
    const scheduler = new DeadlineScheduler({ now: 0n });
    let fired = 0;
    const b = scheduler.register('b', 50n, () => fired++, GROUP_B);
    scheduler.register('b2', 60n, () => fired++, GROUP_B);
    scheduler.pauseGroup(GROUP_B);

    assert.equal(scheduler.cancel(b), true);
    assert.equal(scheduler.cancel(b), false);
    assert.equal(scheduler.parkedCount(GROUP_B), 1);
    assert.deepEqual(
      scheduler.cancellations().map((c) => [c.rpcId, c.group, c.cancelledAt.toString()]),
      [['b', GROUP_B, '0']],
    );

    scheduler.resumeGroup(GROUP_B);
    scheduler.advance({ target: 1000n });
    assert.equal(fired, 1, 'only the surviving registration fires');
  });

  it('re-registers the same RPC id while paused: old handle goes stale, new generation waits', () => {
    const scheduler = new DeadlineScheduler({ now: 0n });
    const rec = recorder();
    const oldHandle = scheduler.register('b', 50n, () => rec.log.push({ rpcId: 'old-fire', group: GROUP_B, at: scheduler.now() }), GROUP_B);
    scheduler.pauseGroup(GROUP_B);

    // Re-register the same id while the group is frozen.
    const newHandle = scheduler.register('b', 65n, rec.callback(scheduler, 'b'), GROUP_B);

    assert.equal(scheduler.isActive(oldHandle), false, 'old handle is invalidated');
    assert.equal(scheduler.cancel(oldHandle), false);
    assert.equal(scheduler.reschedule(oldHandle, 1n), false);
    assert.notEqual(newHandle.generation, oldHandle.generation);
    assert.equal(newHandle.group, GROUP_B);
    // New registration records its own remaining time from the pause clock.
    assert.equal(scheduler.remainingOf(newHandle), 65n);
    assert.equal(scheduler.parkedCount(GROUP_B), 1);
    assert.equal(scheduler.activeCount(), 1);

    scheduler.advance({ target: 100n });
    assert.deepEqual(rec.ids(), [], 'nothing fires while paused');

    scheduler.advance({ target: 200n });
    scheduler.resumeGroup(GROUP_B);
    assert.equal(scheduler.deadlineOf(newHandle), 265n, 're-armed from the resume clock');
    scheduler.advance({ target: 1000n });
    assert.deepEqual(rec.ids(), ['b']);
    assert.equal(scheduler.expiries().length, 1);
    assert.equal(scheduler.expiries()[0].generation, newHandle.generation);
  });

  it('reschedules a paused registration in place, keeping its handle and sequence', () => {
    const scheduler = new DeadlineScheduler({ now: 0n });
    const order: string[] = [];
    const first = scheduler.register('first', 50n, (h) => order.push(h.rpcId), GROUP_B);
    scheduler.register('second', 50n, (h) => order.push(h.rpcId), GROUP_B);
    scheduler.pauseGroup(GROUP_B);

    // Move 'first' earlier while frozen; it must still precede 'second' on a tie.
    assert.equal(scheduler.reschedule(first, 10n), true);
    assert.equal(scheduler.remainingOf(first), 10n);
    assert.equal(scheduler.isActive(first), true);

    scheduler.advance({ target: 30n });
    scheduler.resumeGroup(GROUP_B);
    assert.equal(scheduler.deadlineOf(first), 40n, 'same seq, re-armed from resume');
    scheduler.advance({ target: 1000n });
    assert.deepEqual(order, ['first', 'second']);
  });
});

describe('the required interleaving: pause another group mid-advance', () => {
  it('freezes, crosses the original deadline, resumes and swaps an id', () => {
    const scheduler = new DeadlineScheduler({ now: 0n });
    const rec = recorder();

    // Beta's three timers are all due in the window the advance will cross.
    const b1 = scheduler.register('b1', 50n, rec.callback(scheduler, 'b1'), GROUP_B);
    const b2 = scheduler.register('b2', 60n, rec.callback(scheduler, 'b2'), GROUP_B);
    const b3old = scheduler.register('b3', 70n, rec.callback(scheduler, 'b3-old'), GROUP_B);
    const oldB3Generation = b3old.generation;

    // Alpha runs across beta's original due times.  Its first callback pauses
    // beta; a later alpha callback resumes beta and swaps the id 'b3'.
    let resumedCount = -1;
    let b3new!: DeadlineHandle;

    scheduler.register(
      'a1',
      10n,
      () => {
        rec.log.push({ rpcId: 'a1', group: GROUP_A, at: scheduler.now() });
        assert.equal(scheduler.pauseGroup(GROUP_B), 3);
      },
      GROUP_A,
    );

    scheduler.register(
      'a2',
      90n,
      () => {
        rec.log.push({ rpcId: 'a2', group: GROUP_A, at: scheduler.now() });
        // We are now past beta's 50/60/70, but they must not have fired.
        resumedCount = scheduler.resumeGroup(GROUP_B);
        b3new = scheduler.register('b3', 120n, rec.callback(scheduler, 'b3-new'), GROUP_B);
      },
      GROUP_A,
    );

    scheduler.register('a3', 200n, rec.callback(scheduler, 'a3'), GROUP_A);

    const result = scheduler.advance({ target: 300n });

    // Exactly the six callbacks that should ever run, each once, in order.
    assert.deepEqual(rec.summary(), [
      ['a1', GROUP_A, '10'],
      ['a2', GROUP_A, '90'],
      ['b3-new', GROUP_B, '120'],
      ['b1', GROUP_B, '130'],
      ['b2', GROUP_B, '140'],
      ['a3', GROUP_A, '200'],
    ]);

    assert.equal(resumedCount, 3);

    // b3's old handle is dead; its old generation never fired.
    assert.equal(scheduler.isActive(b3old), false);
    assert.equal(b3old.generation, oldB3Generation);
    assert.notEqual(b3new.generation, oldB3Generation);
    assert.equal(
      scheduler.expiries().some((e) => e.generation === oldB3Generation),
      false,
      'the superseded generation must never fire',
    );

    // Every registration that fired did so exactly once.
    const firedGenerations = scheduler.expiries().map((e) => e.generation);
    assert.equal(new Set(firedGenerations).size, firedGenerations.length);
    assert.equal(scheduler.expiries().length, 6);
    assert.equal(result.callbacks, 6);
    assert.equal(scheduler.activeCount(), 0);
    assert.equal(scheduler.indexSize(), 0);

    // b1/b2 were re-armed from the resume moment (t=90): 90+40 and 90+50.
    assert.deepEqual(
      scheduler.expiries().map((e) => [e.rpcId, e.deadline.toString(), e.firedAt.toString()]),
      [
        ['a1', '10', '10'],
        ['a2', '90', '90'],
        ['b3', '120', '120'],
        ['b1', '130', '130'],
        ['b2', '140', '140'],
        ['a3', '200', '200'],
      ],
    );
  });

  it('keeps the interleaving deterministic when the pause happens under a callback budget', () => {
    const scheduler = new DeadlineScheduler({ now: 0n });
    const rec = recorder();

    scheduler.register('b1', 50n, rec.callback(scheduler, 'b1'), GROUP_B);
    scheduler.register('b2', 60n, rec.callback(scheduler, 'b2'), GROUP_B);

    scheduler.register(
      'a1',
      10n,
      () => {
        rec.log.push({ rpcId: 'a1', group: GROUP_A, at: scheduler.now() });
        scheduler.pauseGroup(GROUP_B);
      },
      GROUP_A,
    );
    // A second alpha timer keeps the advance budget-eligible after a1.
    scheduler.register('a2', 20n, rec.callback(scheduler, 'a2'), GROUP_A);

    // Budget of one callback per advance: a1 runs alone, clock stops at 10
    // because alpha work remains due, even though beta is now frozen.
    const first = scheduler.advance({ target: 100n, maxCallbacks: 1 });
    assert.deepEqual(rec.ids(), ['a1']);
    assert.equal(first.hasMore, true);
    assert.equal(first.now, 10n);

    // The paused group stays silent across the resumption toward 100.
    scheduler.advance({ maxCallbacks: 5 });
    assert.deepEqual(rec.ids(), ['a1', 'a2']);
    assert.equal(scheduler.now(), 100n);

    scheduler.resumeGroup(GROUP_B);
    scheduler.advance({ target: 1000n });
    // b1/b2 were paused at t=10, resumed at t=100: 100+40 and 100+50.
    assert.deepEqual(rec.summary(), [
      ['a1', GROUP_A, '10'],
      ['a2', GROUP_A, '20'],
      ['b1', GROUP_B, '140'],
      ['b2', GROUP_B, '150'],
    ]);
  });
});

describe('index accounting with paused groups', () => {
  it('keeps the heap size proportional to unpaused active registrations', () => {
    const scheduler = new DeadlineScheduler({ now: 0n });
    for (let i = 0; i < 1000; i++) {
      scheduler.register(`b${i}`, 1000n + BigInt(i), () => {}, GROUP_B);
    }
    for (let i = 0; i < 250; i++) {
      scheduler.register(`a${i}`, 5000n + BigInt(i), () => {}, GROUP_A);
    }
    assert.equal(scheduler.indexSize(), 1250);

    scheduler.pauseGroup(GROUP_B);
    assert.equal(scheduler.parkedCount(GROUP_B), 1000);
    assert.equal(scheduler.activeCount(), 1250, 'paused registrations stay active');
    assert.ok(
      scheduler.indexSize() <= 250,
      `paused nodes must leave the index, got ${scheduler.indexSize()}`,
    );
    assert.equal(scheduler.staleIndexCount(), 0);

    // Mass mutations while paused do not grow the index back.
    scheduler.resumeGroup(GROUP_B);
    assert.equal(scheduler.indexSize(), 1250);
  });

  it('resumes many registrations that all become due at the same instant', () => {
    const scheduler = new DeadlineScheduler({ now: 0n });
    const order: number[] = [];
    for (let i = 0; i < 500; i++) {
      scheduler.register(`b${i}`, 1000n, () => order.push(i), GROUP_B);
    }
    scheduler.pauseGroup(GROUP_B);
    scheduler.advance({ target: 400n });
    scheduler.resumeGroup(GROUP_B);
    scheduler.advance({ target: 10_000n });
    assert.equal(order.length, 500);
    // Registration order is preserved for the shared resume deadline.
    assert.deepEqual(
      order,
      Array.from({ length: 500 }, (_, i) => i),
    );
  });
});
