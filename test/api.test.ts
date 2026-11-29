import test from 'node:test';
import assert from 'node:assert/strict';

import * as api from '../src/index.ts';

test('public API surface is stable', () => {
  assert.equal(typeof api.CorrelationEngine, 'function');
  assert.equal(typeof api.CorrelationSubscription, 'function');
  assert.equal(typeof api.matchKeyEvents, 'function');
  assert.equal(typeof api.referenceMatches, 'function');
  assert.equal(typeof api.compareEvents, 'function');
  assert.equal(typeof api.emptyDelta, 'function');
  // Window switching entry points.
  assert.equal(typeof api.WindowSchedule, 'function');
});

test('CorrelationEngine exposes event-time window registration', () => {
  const engine = new api.CorrelationEngine({ sources: ['L'], windowMs: 10 });
  assert.equal(typeof engine.registerWindow, 'function');
  const result = engine.registerWindow(1, 20);
  assert.equal(result.status, 'registered');
  assert.deepEqual(result.delta, { retracted: [], added: [] });
  const stats = engine.stats();
  assert.equal(stats.currentWindowMs, 10); // progress still -Infinity
  assert.deepEqual(stats.windowChanges, [{ effectiveFrom: 1, windowMs: 20, sequence: 0 }]);
});

test('emptyDelta returns fresh, independent objects', () => {
  const a = api.emptyDelta();
  const b = api.emptyDelta();
  assert.notEqual(a, b);
  a.added.push({ key: 'k', aId: 'a', bId: 'b', aTime: 0, bTime: 1 });
  assert.equal(b.added.length, 0);
  assert.equal(api.isDeltaEmpty(b), true);
  assert.equal(api.isDeltaEmpty(a), false);
});
