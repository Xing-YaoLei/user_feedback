import test from 'node:test';
import assert from 'node:assert/strict';

import { CorrelationSubscription } from '../src/subscription.ts';
import type { SubscriptionEvent } from '../src/subscription.ts';
import { ev, matchKeys } from './helpers.ts';

test('subscription reports provisional revisions for its key only', () => {
  const updates: SubscriptionEvent[] = [];
  const { subscription, engine } = CorrelationSubscription.create(
    { sources: ['L', 'R'], windowMs: 10 },
    'k',
    (u) => updates.push(u),
  );

  subscription.ingest(ev('b-other', 'R', 'other', 'B', 5)); // ignored by scoped delta
  subscription.ingest(ev('b', 'R', 'k', 'B', 6));
  subscription.ingest(ev('a9', 'L', 'k', 'A', 5));
  subscription.ingest(ev('a1', 'L', 'k', 'A', 1));

  const provisional = updates.filter((u) => u.kind === 'provisional');
  assert.equal(provisional.length, 2);
  const last = provisional.at(-1)!;
  assert.equal(last.kind, 'provisional');
  if (last.kind === 'provisional') {
    assert.deepEqual(matchKeys(last.delta.retracted), ['k:a9->b']);
    assert.deepEqual(matchKeys(last.delta.added), ['k:a1->b']);
  }

  subscription.end();
  const finals = updates.filter((u) => u.kind === 'final');
  assert.equal(finals.length, 1);
  const finalUpdate = finals[0];
  if (finalUpdate.kind === 'final') {
    assert.deepEqual(matchKeys(finalUpdate.matches), ['k:a1->b']);
  }

  assert.deepEqual(matchKeys(subscription.snapshot()), ['k:a1->b']);
});

test('subscription does not emit for rejected or duplicate events', () => {
  const updates: SubscriptionEvent[] = [];
  const { subscription } = CorrelationSubscription.create(
    { sources: ['L'], windowMs: 10 },
    'k',
    (u) => updates.push(u),
  );
  subscription.ingest(ev('a', 'L', 'k', 'A', 1));
  subscription.ingest(ev('a', 'L', 'k', 'A', 1)); // duplicate
  subscription.ingest(ev('x', 'Z', 'k', 'A', 1)); // unknown source
  assert.equal(updates.length, 0);
});

test('subscription emits a window update with the scoped provisional delta', () => {
  const updates: SubscriptionEvent[] = [];
  const { subscription } = CorrelationSubscription.create(
    { sources: ['L', 'R'], windowMs: 10 },
    'k',
    (u) => updates.push(u),
  );
  subscription.ingest(ev('b', 'R', 'k', 'B', 103));
  subscription.ingest(ev('a_old', 'L', 'k', 'A', 95)); // reaches 105
  subscription.ingest(ev('a_new', 'L', 'k', 'A', 100)); // needs window 20 to reach 103
  assert.deepEqual(matchKeys(subscription.snapshot()), ['k:a_old->b']);

  // Widening to 20 from time 100 does not hand b to the later A (a_old keeps it),
  // so there is no scoped change and no window callback.
  const noChange = subscription.registerWindow(100, 20);
  assert.equal(noChange.status, 'registered');
  assert.equal(updates.filter((u) => u.kind === 'window').length, 0);

  // A late acceptable C blocks the old-window A; the match moves to a_new.
  subscription.advanceWatermark('L', 99);
  subscription.advanceWatermark('R', 99);
  subscription.ingest(ev('c', 'R', 'k', 'C', 99));
  const provisional = updates.at(-1)!;
  assert.equal(provisional.kind, 'provisional');
  if (provisional.kind === 'provisional') {
    assert.deepEqual(matchKeys(provisional.delta.retracted), ['k:a_old->b']);
    assert.deepEqual(matchKeys(provisional.delta.added), ['k:a_new->b']);
  }

  // A second switch at the same point (100) with width 0 wins by registration
  // order and drops a_new's reach; it reports through a `window` update that
  // carries the same retract/add delta shape.
  const narrowing = subscription.registerWindow(100, 0);
  assert.equal(narrowing.status, 'registered');
  const windowUpdate = updates.at(-1)!;
  assert.equal(windowUpdate.kind, 'window');
  if (windowUpdate.kind === 'window') {
    assert.equal(windowUpdate.key, 'k');
    assert.equal(windowUpdate.effectiveFrom, 100);
    assert.equal(windowUpdate.windowMs, 0);
    assert.deepEqual(matchKeys(windowUpdate.delta.retracted), ['k:a_new->b']);
    assert.deepEqual(matchKeys(windowUpdate.delta.added), []);
  }
  assert.deepEqual(matchKeys(subscription.snapshot()), []);
});

test('a stale window registration emits nothing on the subscription', () => {
  const updates: SubscriptionEvent[] = [];
  const { subscription } = CorrelationSubscription.create(
    { sources: ['L', 'R'], windowMs: 10 },
    'k',
    (u) => updates.push(u),
  );
  subscription.ingest(ev('b', 'R', 'k', 'B', 5));
  subscription.ingest(ev('a', 'L', 'k', 'A', 0));
  subscription.advanceWatermark('L', 50);
  subscription.advanceWatermark('R', 50);
  const count = updates.length;
  const stale = subscription.registerWindow(50, 20);
  assert.equal(stale.status, 'stale');
  assert.equal(updates.length, count);
});
