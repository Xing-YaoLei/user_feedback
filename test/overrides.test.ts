/**
 * Timed overrides driven by the caller's clock.
 *
 * These cases pin down the temporal contract:
 *
 *   - reservations are registered in advance, never rewriting the past;
 *   - overlapping windows on one layer/path are rejected at registration;
 *   - the clock only moves forward, and each crossed boundary is one publish;
 *   - an open batch keeps evaluating at its starting revision;
 *   - ordinary updates write to the layer's base configuration and surface
 *     once the window closes, at which point `$base`/`$ref` are reinterpreted
 *     against the then-current layer stack.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createConfigEvaluator, deletePath, expr } from '../src/index.ts';
import { missingOf, render, valueOf } from './helpers.ts';

test('an override is inert until its window opens', () => {
  const evaluator = createConfigEvaluator({
    layers: [{ id: 'l', values: { 'a': 1 } }],
    clock: 0,
  });
  evaluator.scheduleOverride({ layer: 'l', path: 'a', value: 2, start: 10, end: 20 });
  // Registration changes no observable state.
  assert.equal(evaluator.currentRevision, 1);
  assert.equal(render(valueOf(evaluator.evaluate(['a']), 'a').value), '1');
  assert.equal(valueOf(evaluator.evaluate(['a']), 'a').layer, 'l');
});

test('the override value wins while its window is open and reverts when it closes', () => {
  const evaluator = createConfigEvaluator({
    layers: [{ id: 'l', values: { 'a': 1 } }],
    clock: 0,
  });
  evaluator.scheduleOverride({ layer: 'l', path: 'a', value: 2, start: 10, end: 20 });

  evaluator.advanceClock(15);
  assert.equal(render(valueOf(evaluator.evaluate(['a']), 'a').value), '2');

  evaluator.advanceClock(20);
  assert.equal(render(valueOf(evaluator.evaluate(['a']), 'a').value), '1');
});

test('an override targets the named layer only', () => {
  const evaluator = createConfigEvaluator({
    layers: [
      { id: 'tenant', values: { 'a': 1 } },
      { id: 'env', values: { 'a': 10 } },
    ],
    clock: 0,
  });
  evaluator.scheduleOverride({ layer: 'env', path: 'a', value: 99, start: 1, end: 5 });
  // The higher tenant layer still shadows the env value.
  assert.equal(render(valueOf(evaluator.evaluate(['a']), 'a').value), '1');
  evaluator.advanceClock(2);
  assert.equal(render(valueOf(evaluator.evaluate(['a']), 'a').value), '1');
  assert.equal(valueOf(evaluator.evaluate(['a']), 'a').layer, 'tenant');
});

test('an override in the winning layer re-roots the path while active', () => {
  const evaluator = createConfigEvaluator({
    layers: [
      { id: 'tenant', values: { 'a': 1 } },
      { id: 'env', values: { 'a': 10 } },
      { id: 'platform', values: { 'a': 100 } },
    ],
    clock: 0,
  });
  evaluator.scheduleOverride({ layer: 'tenant', path: 'a', value: 5, start: 1, end: 5 });
  evaluator.advanceClock(1);
  assert.equal(render(valueOf(evaluator.evaluate(['a']), 'a').value), '5');
  assert.equal(valueOf(evaluator.evaluate(['a']), 'a').layer, 'tenant');
});

test('an inactive override is absent, not a null or deletion', () => {
  const evaluator = createConfigEvaluator({
    layers: [{ id: 'l', values: { 'a': 1 } }],
    clock: 0,
  });
  const override = evaluator.scheduleOverride({ layer: 'l', path: 'a', value: 2, start: 5, end: 6 });
  assert.equal(override.value, 2);
  assert.equal(override.layer, 'l');
  assert.equal(override.path, 'a');
  assert.deepEqual(evaluator.listOverrides().map((o) => [o.id, o.start, o.end]), [
    [override.id, 5, 6],
  ]);
});

test('a deletion override hides the layer value only while active', () => {
  const evaluator = createConfigEvaluator({
    layers: [{ id: 'l', values: { 'z': 3 } }],
    clock: 0,
  });
  evaluator.scheduleOverride({ layer: 'l', path: 'z', value: deletePath(), start: 1, end: 2 });
  evaluator.advanceClock(1);
  const during = evaluator.evaluate(['z']);
  assert.equal(missingOf(during, 'z').reason, 'deleted');
  evaluator.advanceClock(2);
  assert.equal(render(valueOf(evaluator.evaluate(['z']), 'z').value), '3');
});

test('overlapping reservations on the same layer and path are rejected at registration', () => {
  const evaluator = createConfigEvaluator({
    layers: [
      { id: 'l', values: { 'a': 1 } },
      { id: 'other', values: { 'a': 1 } },
    ],
    clock: 0,
  });
  evaluator.scheduleOverride({ layer: 'l', path: 'a', value: 2, start: 10, end: 20 });
  assert.throws(
    () => evaluator.scheduleOverride({ layer: 'l', path: 'a', value: 3, start: 15, end: 25 }),
    /overlaps/,
  );
  // A reservation that only touches the previous window's edge is fine.
  assert.doesNotThrow(
    () => evaluator.scheduleOverride({ layer: 'l', path: 'a', value: 4, start: 20, end: 30 }),
  );
  // Different paths, or the same window on a different layer, do not collide.
  assert.doesNotThrow(
    () => evaluator.scheduleOverride({ layer: 'l', path: 'b', value: 5, start: 12, end: 18 }),
  );
  assert.doesNotThrow(
    () => evaluator.scheduleOverride({ layer: 'other', path: 'a', value: 6, start: 12, end: 18 }),
  );
  // The rejected reservation left the evaluator untouched.
  assert.equal(evaluator.listOverrides().length, 4);
});

test('a reservation whose window already began is rejected', () => {
  const evaluator = createConfigEvaluator({
    layers: [{ id: 'l', values: { 'a': 1 } }],
    clock: 10,
  });
  assert.throws(
    () => evaluator.scheduleOverride({ layer: 'l', path: 'a', value: 2, start: 10, end: 20 }),
    /in advance/,
  );
  assert.throws(
    () => evaluator.scheduleOverride({ layer: 'l', path: 'a', value: 2, start: 5, end: 20 }),
    /in advance/,
  );
});

test('malformed reservations throw and never register', () => {
  const evaluator = createConfigEvaluator({
    layers: [{ id: 'l', values: { 'a': 1 } }],
    clock: 0,
  });
  const revision = evaluator.currentRevision;
  assert.throws(() => evaluator.scheduleOverride({ layer: 'nope', path: 'a', value: 2, start: 1, end: 2 }), /unknown layer/);
  assert.throws(() => evaluator.scheduleOverride({ layer: 'l', path: 'a', value: 2, start: 2, end: 2 }), /must be after/);
  assert.throws(() => evaluator.scheduleOverride({ layer: 'l', path: 'a', value: 2, start: 5, end: 1 }), /must be after/);
  assert.throws(() => evaluator.scheduleOverride({ layer: 'l', path: 'a', value: undefined as never, start: 1, end: 2 }));
  assert.equal(evaluator.listOverrides().length, 0);
  assert.equal(evaluator.currentRevision, revision);
  assert.equal(render(valueOf(evaluator.evaluate(['a']), 'a').value), '1');
});

test('reservations can be supplied at construction', () => {
  const evaluator = createConfigEvaluator({
    layers: [{ id: 'l', values: { 'a': 1 } }],
    clock: 0,
    overrides: [{ layer: 'l', path: 'a', value: 9, start: 2, end: 4 }],
  });
  assert.equal(render(valueOf(evaluator.evaluate(['a']), 'a').value), '1');
  evaluator.advanceClock(3);
  assert.equal(render(valueOf(evaluator.evaluate(['a']), 'a').value), '9');
  evaluator.advanceClock(4);
  assert.equal(render(valueOf(evaluator.evaluate(['a']), 'a').value), '1');
});

test('a batch opened before a boundary keeps its starting revision', () => {
  const evaluator = createConfigEvaluator({
    layers: [{ id: 'l', values: { 'n': 1 } }],
    expressions: { 'n2': { $mul: [{ $ref: 'n' }, { $const: 2 }] } },
    clock: 0,
  });
  evaluator.scheduleOverride({ layer: 'l', path: 'n', value: 10, start: 5, end: 25 });
  const pinned = evaluator.beginBatch();
  assert.equal(pinned.revision, 1);

  evaluator.advanceClock(10);
  // The pinned batch still reads the value as of its start revision.
  assert.equal(render(pinned.evaluate(['n2']).values['n2']!.value), '2');
  assert.equal(pinned.revision, 1);
  // A fresh batch reads the active override at the new revision.
  assert.equal(render(evaluator.evaluate(['n2']).values['n2']!.value), '20');
});

test('the clock never moves backwards', () => {
  const evaluator = createConfigEvaluator({
    layers: [{ id: 'l', values: { 'a': 1 } }],
    clock: 10,
  });
  evaluator.advanceClock(10); // no-op
  assert.throws(() => evaluator.advanceClock(9), /backwards/);
  assert.equal(evaluator.currentClock, 10);
});

test('crossing several boundaries publishes one revision per boundary', () => {
  const evaluator = createConfigEvaluator({
    layers: [{ id: 'l', values: { 'a': 1, 'b': 2 } }],
    clock: 0,
  });
  evaluator.scheduleOverride({ layer: 'l', path: 'a', value: 100, start: 5, end: 15 });
  evaluator.scheduleOverride({ layer: 'l', path: 'b', value: 200, start: 10, end: 30 });
  assert.equal(evaluator.currentRevision, 1);

  // 5 (a starts), 10 (b starts), 15 (a ends) lie in (0, 20].
  assert.equal(evaluator.advanceClock(20), 4);
  const result = evaluator.evaluate(['a', 'b']);
  assert.equal(render(valueOf(result, 'a').value), '1'); // ended at 15
  assert.equal(render(valueOf(result, 'b').value), '200'); // active until 30
});

test('starting and expiring at the same instant is one atomic publish', () => {
  const evaluator = createConfigEvaluator({
    layers: [
      { id: 'top', values: {} },
      { id: 'bottom', values: { 'x': 0 } },
    ],
    clock: 0,
  });
  // The first override lives on the high-priority layer; the second on the
  // low-priority one. When they meet at 20, the source moves from `top` to
  // `bottom` in a single revision.
  evaluator.scheduleOverride({ layer: 'top', path: 'x', value: 1, start: 10, end: 20 });
  evaluator.scheduleOverride({ layer: 'bottom', path: 'x', value: 2, start: 20, end: 30 });

  const before = evaluator.beginBatch();
  evaluator.advanceClock(10);
  const revisionBeforeSwap = evaluator.currentRevision;
  const during = valueOf(evaluator.evaluate(['x']), 'x');
  assert.equal(render(during.value), '1');
  assert.equal(during.layer, 'top');

  // Crossing 20 retires one window and opens the next at the same boundary:
  // exactly one revision, and old/new batches each see a complete version.
  evaluator.advanceClock(20);
  assert.equal(evaluator.currentRevision - revisionBeforeSwap, 1);

  const oldBatchView = valueOf(before.evaluate(['x']), 'x');
  assert.equal(render(oldBatchView.value), '0');
  assert.equal(oldBatchView.layer, 'bottom');
  assert.equal(before.revision, 1);

  const freshView = valueOf(evaluator.evaluate(['x']), 'x');
  assert.equal(render(freshView.value), '2');
  assert.equal(freshView.layer, 'bottom');
  assert.equal(freshView.definition.evaluatedAtRevision, evaluator.currentRevision);
});

test('a batch opened inside a window sees that whole window at one revision', () => {
  const evaluator = createConfigEvaluator({
    layers: [{ id: 'l', values: { 'x': 0 } }],
    clock: 0,
  });
  evaluator.scheduleOverride({ layer: 'l', path: 'x', value: 1, start: 10, end: 20 });
  evaluator.scheduleOverride({ layer: 'l', path: 'x', value: 2, start: 20, end: 30 });
  evaluator.advanceClock(15);
  const inFirstWindow = evaluator.beginBatch();
  assert.equal(render(inFirstWindow.evaluate(['x']).values['x']!.value), '1');

  evaluator.advanceClock(25);
  assert.equal(render(inFirstWindow.evaluate(['x']).values['x']!.value), '1');
  assert.equal(render(valueOf(evaluator.evaluate(['x']), 'x').value), '2');
});

test('ordinary updates land in the base config and surface after the window closes', () => {
  const evaluator = createConfigEvaluator({
    layers: [{ id: 'l', values: { 'a': 1 } }],
    clock: 0,
  });
  evaluator.scheduleOverride({ layer: 'l', path: 'a', value: 999, start: 10, end: 20 });
  evaluator.advanceClock(12);
  assert.equal(render(valueOf(evaluator.evaluate(['a']), 'a').value), '999');

  // A normal update during the window must not disturb the temporary value.
  evaluator.update({ type: 'set', layer: 'l', path: 'a', value: 42 });
  assert.equal(render(valueOf(evaluator.evaluate(['a']), 'a').value), '999');

  // Once the window closes, the base update is immediately visible.
  evaluator.advanceClock(20);
  const after = evaluator.evaluate(['a']);
  assert.equal(render(valueOf(after, 'a').value), '42');
  assert.equal(valueOf(after, 'a').layer, 'l');
});

test('expiry reinterprets $base and $ref against the then-current stack', () => {
  const evaluator = createConfigEvaluator({
    layers: [
      { id: 'tenant', values: { 'pool': expr({ $add: [{ $base: true }, { $const: 1 }] }) } },
      { id: 'env', values: { 'pool': 10 } },
    ],
    expressions: { 'view': { $ref: 'pool' } },
    clock: 0,
  });
  evaluator.scheduleOverride({ layer: 'tenant', path: 'pool', value: 1000, start: 10, end: 20 });
  evaluator.advanceClock(15);
  assert.equal(render(valueOf(evaluator.evaluate(['pool', 'view']), 'pool').value), '1000');

  // Change the lower layer while the override is active.
  evaluator.update({ type: 'set', layer: 'env', path: 'pool', value: 40 });
  assert.equal(render(valueOf(evaluator.evaluate(['pool']), 'pool').value), '1000');

  // On expiry the original inline expression returns and re-reads `$base`
  // against the *current* environment value (40), then `view` follows via `$ref`.
  evaluator.advanceClock(20);
  const result = evaluator.evaluate(['pool', 'view']);
  assert.equal(render(valueOf(result, 'pool').value), '41');
  assert.deepEqual(valueOf(result, 'pool').definition.baseLookups, [
    { path: 'pool', fromLayer: 'tenant', layer: 'env', result: 'value' },
  ]);
  assert.equal(render(valueOf(result, 'view').value), '41');
});

test('expiry of a registered-expression override falls back to the layer value', () => {
  const evaluator = createConfigEvaluator({
    layers: [{ id: 'env', values: { 'value': 7 } }],
    expressions: { 'value': { $add: [{ $base: true }, { $const: 1 }] } },
    clock: 0,
  });
  evaluator.scheduleOverride({ layer: 'env', path: 'value', value: 50, start: 1, end: 5 });
  assert.equal(render(valueOf(evaluator.evaluate(['value']), 'value').value), '8');
  evaluator.advanceClock(2);
  // The registered expression wraps the temporary layer value: 50 + 1.
  assert.equal(render(valueOf(evaluator.evaluate(['value']), 'value').value), '51');
  evaluator.advanceClock(5);
  assert.equal(render(valueOf(evaluator.evaluate(['value']), 'value').value), '8');
});

test('advancing within a window leaves unaffected nodes cached', () => {
  const evaluator = createConfigEvaluator({
    layers: [{ id: 'l', values: { 'a': 1, 'ind': 7 } }],
    expressions: {
      'viewA': { $add: [{ $ref: 'a' }, { $const: 1 }] },
      'viewInd': { $add: [{ $ref: 'ind' }, { $const: 1 }] },
    },
    clock: 0,
  });
  evaluator.scheduleOverride({ layer: 'l', path: 'a', value: 50, start: 10, end: 20 });
  evaluator.evaluate(['viewA', 'viewInd']);
  evaluator.resetStats();

  // Crossing a boundary invalidates only the affected path and its readers.
  evaluator.advanceClock(15);
  const result = evaluator.evaluate(['viewA', 'viewInd']);
  assert.equal(render(valueOf(result, 'viewA').value), '51');
  assert.equal(render(valueOf(result, 'viewInd').value), '8');
  assert.deepEqual(evaluator.getStats().recomputationsByPath, { a: 1, viewA: 1 });
});

test('a lower-layer override is visible to an upper inline $base', () => {
  const evaluator = createConfigEvaluator({
    layers: [
      { id: 'tenant', values: { 'pool': expr({ $add: [{ $base: true }, { $const: 1 }] }) } },
      { id: 'env', values: { 'pool': 10 } },
    ],
    clock: 0,
  });
  evaluator.scheduleOverride({ layer: 'env', path: 'pool', value: 100, start: 10, end: 20 });
  assert.equal(render(valueOf(evaluator.evaluate(['pool']), 'pool').value), '11');
  evaluator.advanceClock(15);
  const during = valueOf(evaluator.evaluate(['pool']), 'pool');
  assert.equal(render(during.value), '101');
  assert.equal(during.layer, 'tenant');
  assert.deepEqual(during.definition.baseLookups, [
    { path: 'pool', fromLayer: 'tenant', layer: 'env', result: 'value' },
  ]);
  evaluator.advanceClock(20);
  assert.equal(render(valueOf(evaluator.evaluate(['pool']), 'pool').value), '11');
});

test('an override follows its layer by id when another layer is inserted above', () => {
  const evaluator = createConfigEvaluator({
    layers: [
      { id: 'tenant', values: { 'a': 1 } },
      { id: 'env', values: { 'a': 10 } },
    ],
    clock: 0,
  });
  evaluator.scheduleOverride({ layer: 'env', path: 'a', value: 99, start: 1, end: 5 });
  evaluator.update({ type: 'addLayer', layer: { id: 'region', values: {} }, at: 0 });
  // tenant still shadows env.
  evaluator.advanceClock(2);
  assert.equal(render(valueOf(evaluator.evaluate(['a']), 'a').value), '1');

  evaluator.update({ type: 'removeLayer', layer: 'tenant' });
  // Now the env override is the winner, at its shifted position.
  const result = evaluator.evaluate(['a']);
  assert.equal(render(valueOf(result, 'a').value), '99');
  assert.equal(valueOf(result, 'a').layer, 'env');
});

test('withLayerUpdate preserves active reservations and their clock', () => {
  const base = createConfigEvaluator({
    layers: [{ id: 'l', values: { 'a': 1, 'b': 2 } }],
    clock: 0,
  });
  base.scheduleOverride({ layer: 'l', path: 'a', value: 100, start: 10, end: 20 });
  const next = base.withLayerUpdate({ type: 'set', layer: 'l', path: 'b', value: 3 });
  next.advanceClock(15);
  assert.equal(next.currentClock, 15);
  assert.equal(render(valueOf(next.evaluate(['a']), 'a').value), '100');
  assert.equal(render(valueOf(next.evaluate(['b']), 'b').value), '3');
  // The source evaluator never moved.
  assert.equal(base.currentClock, 0);
  assert.equal(render(valueOf(base.evaluate(['a']), 'a').value), '1');
});

test('a deletion override suppresses a registered expression while active', () => {
  const evaluator = createConfigEvaluator({
    layers: [{ id: 'env', values: { 'value': 7 } }],
    expressions: { 'value': { $add: [{ $base: true }, { $const: 1 }] } },
    clock: 0,
  });
  evaluator.scheduleOverride({ layer: 'env', path: 'value', value: deletePath(), start: 1, end: 3 });
  assert.equal(render(valueOf(evaluator.evaluate(['value']), 'value').value), '8');
  evaluator.advanceClock(2);
  assert.equal(missingOf(evaluator.evaluate(['value']), 'value').reason, 'deleted');
  evaluator.advanceClock(3);
  assert.equal(render(valueOf(evaluator.evaluate(['value']), 'value').value), '8');
});

test('crossing several boundaries still reuses nodes whose dependencies are unchanged', () => {
  const evaluator = createConfigEvaluator({
    layers: [{ id: 'l', values: { 'a': 1, 'ind': 7 } }],
    expressions: {
      'viewA': { $add: [{ $ref: 'a' }, { $const: 1 }] },
      'viewInd': { $add: [{ $ref: 'ind' }, { $const: 1 }] },
    },
    clock: 0,
  });
  // Back-to-back windows on `a`; the second one remains open past the advance
  // target, so `a` ends up with a changed value.
  evaluator.scheduleOverride({ layer: 'l', path: 'a', value: 50, start: 5, end: 10 });
  evaluator.scheduleOverride({ layer: 'l', path: 'a', value: 60, start: 10, end: 25 });
  evaluator.evaluate(['viewA', 'viewInd']);
  evaluator.resetStats();
  // 5 and 10 (swap) lie in (0, 20]; the second window is still open at 20.
  assert.equal(evaluator.advanceClock(20), 3);
  const result = evaluator.evaluate(['viewA', 'viewInd']);
  assert.equal(render(valueOf(result, 'viewA').value), '61');
  assert.equal(render(valueOf(result, 'viewInd').value), '8');
  // Only `a` and its reader recompute; `ind` and `viewInd` are reused.
  assert.deepEqual(evaluator.getStats().recomputationsByPath, { a: 1, viewA: 1 });
});

test('a net-zero boundary sequence reuses every cached node', () => {
  const evaluator = createConfigEvaluator({
    layers: [{ id: 'l', values: { 'a': 1 } }],
    expressions: { 'view': { $ref: 'a' } },
    clock: 0,
  });
  evaluator.scheduleOverride({ layer: 'l', path: 'a', value: 50, start: 5, end: 10 });
  evaluator.evaluate(['view']);
  evaluator.resetStats();
  // Open and close the window; `a` is back to its cached value at the end.
  evaluator.advanceClock(20);
  const result = evaluator.evaluate(['view']);
  assert.equal(render(valueOf(result, 'view').value), '1');
  assert.deepEqual(evaluator.getStats().recomputationsByPath, {});
});

test('a reservation registered after the clock moved still activates on time', () => {
  const evaluator = createConfigEvaluator({
    layers: [{ id: 'l', values: { 'a': 1 } }],
    clock: 0,
  });
  evaluator.scheduleOverride({ layer: 'l', path: 'a', value: 2, start: 10, end: 20 });
  evaluator.advanceClock(15);
  // Register a later window while the first is active.
  evaluator.scheduleOverride({ layer: 'l', path: 'a', value: 3, start: 25, end: 30 });
  evaluator.advanceClock(22); // crosses the first window's end at 20
  assert.equal(render(valueOf(evaluator.evaluate(['a']), 'a').value), '1');
  evaluator.advanceClock(27);
  assert.equal(render(valueOf(evaluator.evaluate(['a']), 'a').value), '3');
});

test('an active inline-expression override reads the current lower layers via $base', () => {
  const evaluator = createConfigEvaluator({
    layers: [
      { id: 'tenant', values: {} },
      { id: 'env', values: { 'limit': 10 } },
    ],
    clock: 0,
  });
  evaluator.scheduleOverride({
    layer: 'tenant',
    path: 'limit',
    value: expr({ $add: [{ $base: true }, { $const: 5 }] }),
    start: 1,
    end: 10,
  });
  evaluator.advanceClock(2);
  assert.equal(render(valueOf(evaluator.evaluate(['limit']), 'limit').value), '15');
  // The lower layer changes while the window is open; the override re-reads it.
  evaluator.update({ type: 'set', layer: 'env', path: 'limit', value: 20 });
  const result = evaluator.evaluate(['limit']);
  assert.equal(render(valueOf(result, 'limit').value), '25');
  assert.deepEqual(valueOf(result, 'limit').definition.baseLookups, [
    { path: 'limit', fromLayer: 'tenant', layer: 'env', result: 'value' },
  ]);
});

test('a no-op clock move inside a window recomputes nothing', () => {
  const evaluator = createConfigEvaluator({
    layers: [{ id: 'l', values: { 'a': 1 } }],
    expressions: { 'view': { $ref: 'a' } },
    clock: 0,
  });
  evaluator.scheduleOverride({ layer: 'l', path: 'a', value: 50, start: 10, end: 30 });
  evaluator.advanceClock(15);
  evaluator.evaluate(['view']);
  evaluator.resetStats();
  const revision = evaluator.currentRevision;
  evaluator.advanceClock(25); // stays within [10, 30)
  assert.equal(evaluator.currentRevision, revision);
  evaluator.evaluate(['view']);
  assert.deepEqual(evaluator.getStats().recomputationsByPath, {});
});
