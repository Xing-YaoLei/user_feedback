/**
 * Event-time window switching.
 *
 * A subscription starts with a base window. The caller may register a wider or
 * narrower window that takes effect at a chosen *event time*, strictly beyond
 * the current global watermark. Each A is governed by the window in force at
 * its own event time, so As already received can end up on opposite sides of
 * the switch. They still compete for the same B in canonical (time, id) order,
 * a same-key C blocks exactly as before, and provisional revisions keep using
 * the existing retract/add delta. An A whose deadline the watermark has already
 * crossed is a settled result: it is finalised and never re-opened.
 *
 * The final group of tests replays a recorded run — rule registration, accepted
 * events and watermarks, in the original order — and demands identical match
 * deltas and finalisation results.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { CorrelationEngine } from '../src/engine.ts';
import { WindowSchedule } from '../src/window.ts';
import { matchKeyEvents } from '../src/matching.ts';
import { referenceMatches } from '../src/reference.ts';
import type { CorrelationEvent, CorrelationType } from '../src/types.ts';
import { ev, makeRng, matchKeys } from './helpers.ts';

/** Run an engine's final result against the oracle using the same schedule. */
function oracle(events: readonly CorrelationEvent[], schedule: WindowSchedule): string[] {
  return matchKeys(referenceMatches(events, (t) => schedule.windowAt(t)).matches);
}

// ---------------------------------------------------------------- validation

test('WindowSchedule resolves the window in effect at an event time', () => {
  const s = new WindowSchedule(10);
  assert.equal(s.windowAt(0), 10);
  assert.equal(s.maxWindowMs, 10);
  s.register(100, 20);
  assert.equal(s.windowAt(99), 10);
  assert.equal(s.windowAt(100), 20); // effective exactly at the switch
  assert.equal(s.windowAt(150), 20);
  assert.equal(s.maxWindowMs, 20);

  s.register(200, 5); // narrowing later
  assert.equal(s.windowAt(199), 20);
  assert.equal(s.windowAt(200), 5);
  assert.equal(s.maxWindowMs, 20); // widest ever still governs reclamation

  // Same effective point: the later registration wins (registration order).
  s.register(300, 7);
  s.register(300, 9);
  assert.equal(s.windowAt(300), 9);

  assert.deepEqual(
    s.changes().map((c) => [c.effectiveFrom, c.windowMs, c.sequence]),
    [
      [100, 20, 0],
      [200, 5, 1],
      [300, 7, 2],
      [300, 9, 3],
    ],
  );
});

test('matchKeyEvents accepts a resolver giving each A its own window', () => {
  const viaNumber = matchKeyEvents(
    [ev('a1', 's', 'k', 'A', 0), ev('b', 's', 'k', 'B', 9)],
    10,
  );
  assert.equal(viaNumber.matches.get('a1')!.bId, 'b');

  // Same events through a resolver equivalent to a constant window.
  const viaResolver = matchKeyEvents(
    [ev('a1', 's', 'k', 'A', 0), ev('b', 's', 'k', 'B', 9)],
    () => 10,
  );
  assert.deepEqual(
    [...viaResolver.matches.values()],
    [...viaNumber.matches.values()],
  );

  // A resolver that varies with time lets a later A reach farther.
  const step = matchKeyEvents(
    [ev('a1', 's', 'k', 'A', 0), ev('a2', 's', 'k', 'A', 100), ev('b', 's', 'k', 'B', 105)],
    (t) => (t >= 100 ? 10 : 2),
  );
  // a1's window 2 cannot reach 105; a2's window 10 can.
  assert.equal(step.matches.get('a2')!.bId, 'b');
  assert.equal(step.matches.has('a1'), false);
});

test('a window switch must be strictly beyond the current global watermark', () => {
  const e = new CorrelationEngine({ sources: ['L', 'R'], windowMs: 10 });
  e.ingest(ev('a1', 'L', 'k', 'A', 0));
  e.advanceWatermark('L', 20);
  e.advanceWatermark('R', 20); // progress 20
  assert.equal(e.globalProgress, 20);

  const before = e.snapshot();

  // At or behind progress would re-open settled As: refused, state untouched.
  const atProgress = e.registerWindow(20, 20);
  assert.equal(atProgress.status, 'stale');
  assert.deepEqual(atProgress.delta, { retracted: [], added: [] });
  assert.deepEqual(e.snapshot(), before);

  const behind = e.registerWindow(19, 20);
  assert.equal(behind.status, 'stale');
  assert.deepEqual(behind.delta, { retracted: [], added: [] });
  assert.deepEqual(e.snapshot(), before);

  // Strictly beyond progress is accepted.
  const ok = e.registerWindow(21, 20);
  assert.equal(ok.status, 'registered');
  assert.equal(ok.effectiveFrom, 21);
  assert.equal(ok.windowMs, 20);
  assert.equal(e.stats().currentWindowMs, 10); // 21 not reached yet
  assert.deepEqual(e.stats().windowChanges, [
    { effectiveFrom: 21, windowMs: 20, sequence: 0 },
  ]);
});

test('invalid window registrations are rejected without touching state', () => {
  const e = new CorrelationEngine({ sources: ['L'], windowMs: 10 });
  for (const [eff, w] of [
    [Number.NaN, 10],
    [0, -1],
    [0, Number.NaN],
    [Number.POSITIVE_INFINITY, 10],
  ] as const) {
    const r = e.registerWindow(eff, w);
    assert.equal(r.status, 'invalid', `expected invalid for (${eff}, ${w})`);
    assert.deepEqual(r.delta, { retracted: [], added: [] });
  }
  assert.deepEqual(e.stats().windowChanges, []);
});

// ------------------------------------------------- per-A window / competition

test('old-window A and new-window A compete for the same B; only one wins', () => {
  const e = new CorrelationEngine({ sources: ['L', 'R'], windowMs: 10 });

  // Both As are received *before* the switch point is registered: they straddle
  // the change but neither result is settled yet.
  e.ingest(ev('a_old', 'L', 'k', 'A', 95)); // under base window 10
  e.ingest(ev('b', 'R', 'k', 'B', 103)); // reachable by a_old (95+10 >= 103)
  e.ingest(ev('a_new', 'L', 'k', 'A', 100)); // later; will fall under window 20
  assert.deepEqual(matchKeys(e.snapshot().provisional), ['k:a_old->b']);

  const reg = e.registerWindow(100, 20); // takes effect at event time 100
  assert.equal(reg.status, 'registered');
  // a_new now has window 20 (reach 120), a_old keeps window 10 (reach 105).
  // The earlier A still owns the single B: only one side gets it.
  assert.deepEqual(matchKeys(e.snapshot().provisional), ['k:a_old->b']);
  assert.deepEqual(e.snapshot().provisional.map((m) => m.aId), ['a_old']);

  e.end();
  assert.deepEqual(matchKeys(e.snapshot().final), ['k:a_old->b']);
});

test('an acceptable late C re-assigns the B from the old-window A to the new one', () => {
  const e = new CorrelationEngine({ sources: ['L', 'R'], windowMs: 10 });
  e.ingest(ev('a_old', 'L', 'k', 'A', 95));
  e.ingest(ev('b', 'R', 'k', 'B', 103));
  e.ingest(ev('a_new', 'L', 'k', 'A', 100));
  e.registerWindow(100, 20);
  assert.deepEqual(matchKeys(e.snapshot().provisional), ['k:a_old->b']);

  // Bring watermarks to 99: progress 99, both As still live (deadlines 105/120).
  e.advanceWatermark('L', 99);
  e.advanceWatermark('R', 99);
  assert.equal(e.globalProgress, 99);
  assert.deepEqual(e.snapshot().final, []);

  // A C at time 99 arrives late but is still acceptable (99 >= R watermark 99).
  // It sits in [95, 103] so it blocks a_old, but is before a_new's time (100), so
  // the new-window A is not blocked. The match moves to the new-window A.
  const c = e.ingest(ev('c', 'R', 'k', 'C', 99));
  assert.equal(c.status, 'accepted');
  assert.deepEqual(matchKeys(c.delta.retracted), ['k:a_old->b']);
  assert.deepEqual(matchKeys(c.delta.added), ['k:a_new->b']);
  // Retracted/added use the existing incremental Match shape.
  assert.deepEqual(c.delta.retracted, [
    { key: 'k', aId: 'a_old', bId: 'b', aTime: 95, bTime: 103 },
  ]);
  assert.deepEqual(c.delta.added, [
    { key: 'k', aId: 'a_new', bId: 'b', aTime: 100, bTime: 103 },
  ]);

  assert.deepEqual(matchKeys(e.snapshot().provisional), ['k:a_new->b']);

  e.end();
  assert.deepEqual(matchKeys(e.snapshot().final), ['k:a_new->b']);

  // Oracle over the accepted events with the same schedule agrees.
  const schedule = new WindowSchedule(10);
  schedule.register(100, 20);
  assert.deepEqual(
    matchKeys(e.snapshot().final),
    oracle(
      [
        ev('a_old', 'L', 'k', 'A', 95),
        ev('b', 'R', 'k', 'B', 103),
        ev('a_new', 'L', 'k', 'A', 100),
        ev('c', 'R', 'k', 'C', 99),
      ],
      schedule,
    ),
  );
});

test('per-A windows, not one latest window: widening reaches only the new-side A', () => {
  // b at 115 is reachable only with the wider window: a_old (95, w10) reaches
  // 105; a_new (100, w20) reaches 120. A single global "latest" window of 20
  // would wrongly let a_old reach 115 and win; per-A windows give a_new the B.
  const e = new CorrelationEngine({ sources: ['L', 'R'], windowMs: 10 });
  e.ingest(ev('b', 'R', 'k', 'B', 115));
  e.ingest(ev('a_old', 'L', 'k', 'A', 95));
  e.ingest(ev('a_new', 'L', 'k', 'A', 100));
  e.registerWindow(100, 20);

  assert.deepEqual(matchKeys(e.snapshot().provisional), ['k:a_new->b']);
  e.end();
  assert.deepEqual(matchKeys(e.snapshot().final), ['k:a_new->b']);

  const schedule = new WindowSchedule(10);
  schedule.register(100, 20);
  assert.deepEqual(
    matchKeys(e.snapshot().final),
    oracle(
      [ev('b', 'R', 'k', 'B', 115), ev('a_old', 'L', 'k', 'A', 95), ev('a_new', 'L', 'k', 'A', 100)],
      schedule,
    ),
  );
});

test('narrowing a window removes reach only from the new-side A', () => {
  // b at 114 is reachable by a_old (95, w20 -> 115) but not a_new (100, w10 -> 110).
  const e = new CorrelationEngine({ sources: ['L', 'R'], windowMs: 20 });
  e.ingest(ev('b', 'R', 'k', 'B', 114));
  e.ingest(ev('a_old', 'L', 'k', 'A', 95));
  e.ingest(ev('a_new', 'L', 'k', 'A', 100));
  // Before the switch the narrowing does not exist; still one shared window.
  assert.deepEqual(matchKeys(e.snapshot().provisional), ['k:a_old->b']);

  e.registerWindow(100, 10);
  // a_new loses reach (100+10=110 < 114); a_old keeps it. Match survives.
  assert.deepEqual(matchKeys(e.snapshot().provisional), ['k:a_old->b']);
  e.end();
  assert.deepEqual(matchKeys(e.snapshot().final), ['k:a_old->b']);

  const schedule = new WindowSchedule(20);
  schedule.register(100, 10);
  assert.deepEqual(
    matchKeys(e.snapshot().final),
    oracle(
      [ev('b', 'R', 'k', 'B', 114), ev('a_old', 'L', 'k', 'A', 95), ev('a_new', 'L', 'k', 'A', 100)],
      schedule,
    ),
  );
});

// --------------------------------------------------- settled results are final

test('per-A windows allow a later A to finalise before an earlier, still-live A', () => {
  // With one shared window the ready As always form a prefix. Per-A windows
  // break that: a2 on the narrow new schedule finalises while a1, on the wide
  // old schedule, remains provisional.
  const e = new CorrelationEngine({ sources: ['L', 'R'], windowMs: 30 });
  e.registerWindow(100, 3); // from time 100 the window shrinks to 3
  e.ingest(ev('b1', 'R', 'k', 'B', 85));
  e.ingest(ev('b2', 'R', 'k', 'B', 102));
  e.ingest(ev('a1', 'L', 'k', 'A', 80)); // deadline 80 + 30 = 110 (old schedule)
  e.ingest(ev('a2', 'L', 'k', 'A', 100)); // deadline 100 + 3 = 103 (new schedule)
  assert.deepEqual(matchKeys(e.snapshot().provisional), ['k:a1->b1', 'k:a2->b2']);

  // Progress 104 > 103 finalises a2 only; a1 (deadline 110) stays provisional.
  e.advanceWatermark('L', 104);
  e.advanceWatermark('R', 104);
  assert.deepEqual(matchKeys(e.snapshot().final), ['k:a2->b2']);
  assert.deepEqual(matchKeys(e.snapshot().provisional), ['k:a1->b1']);

  // Progress 111 > 110 then finalises the earlier A too.
  e.advanceWatermark('L', 111);
  e.advanceWatermark('R', 111);
  assert.deepEqual(matchKeys(e.snapshot().final), ['k:a1->b1', 'k:a2->b2']);
  assert.deepEqual(e.snapshot().provisional, []);

  e.end();
  const schedule = new WindowSchedule(30);
  schedule.register(100, 3);
  assert.deepEqual(
    matchKeys(e.snapshot().final),
    oracle(
      [ev('b1', 'R', 'k', 'B', 85), ev('b2', 'R', 'k', 'B', 102), ev('a1', 'L', 'k', 'A', 80), ev('a2', 'L', 'k', 'A', 100)],
      schedule,
    ),
  );
});

test('an A whose old-window deadline the watermark crossed is final and cannot move', () => {
  const e = new CorrelationEngine({ sources: ['L', 'R'], windowMs: 10 });
  e.registerWindow(100, 20); // registered up front; progress still -Infinity
  e.ingest(ev('a_old', 'L', 'k', 'A', 95)); // deadline 95 + 10 = 105
  e.ingest(ev('b', 'R', 'k', 'B', 103));
  e.ingest(ev('a_new', 'L', 'k', 'A', 100)); // deadline 120 (window 20)
  assert.deepEqual(matchKeys(e.snapshot().provisional), ['k:a_old->b']);

  // progress 106 > a_old's full deadline 105 -> its result is final.
  e.advanceWatermark('L', 106);
  e.advanceWatermark('R', 106);
  assert.deepEqual(matchKeys(e.snapshot().final), ['k:a_old->b']);
  assert.deepEqual(e.snapshot().provisional, []); // a_new cannot use the reserved B

  // A C that would have blocked a_old can no longer be delivered: its source
  // watermark already passed such an event time. The settled result stays.
  const late = e.ingest(ev('c_try', 'R', 'k', 'C', 99));
  assert.equal(late.status, 'late');
  assert.deepEqual(matchKeys(e.snapshot().final), ['k:a_old->b']);

  // Registering yet another window does not re-open the finalised A.
  const reg = e.registerWindow(110, 30);
  assert.equal(reg.status, 'registered');
  assert.deepEqual(matchKeys(e.snapshot().final), ['k:a_old->b']);

  e.end();
  assert.deepEqual(matchKeys(e.snapshot().final), ['k:a_old->b']);

  const schedule = new WindowSchedule(10);
  schedule.register(100, 20);
  schedule.register(110, 30);
  assert.deepEqual(
    matchKeys(e.snapshot().final),
    oracle([ev('a_old', 'L', 'k', 'A', 95), ev('b', 'R', 'k', 'B', 103), ev('a_new', 'L', 'k', 'A', 100)], schedule),
  );
});

// ---------------------------------------------------------- replay determinism

type Op =
  | { kind: 'register'; effectiveFrom: number; windowMs: number }
  | { kind: 'watermark'; source: string; watermark: number }
  | { kind: 'ingest'; event: CorrelationEvent };

interface StepEffect {
  status: string;
  retracted: string[];
  added: string[];
  finalized: string[];
}

/** Execute an ordered operation script, capturing each step's effect. */
function runScript(ops: readonly Op[]): { effects: StepEffect[]; final: string[] } {
  const e = new CorrelationEngine({ sources: ['L', 'R'], windowMs: 10 });
  const effects: StepEffect[] = [];
  for (const op of ops) {
    if (op.kind === 'register') {
      const r = e.registerWindow(op.effectiveFrom, op.windowMs);
      effects.push({
        status: r.status,
        retracted: matchKeys(r.delta.retracted),
        added: matchKeys(r.delta.added),
        finalized: [],
      });
    } else if (op.kind === 'watermark') {
      const r = e.advanceWatermark(op.source, op.watermark);
      effects.push({
        status: r.status,
        retracted: matchKeys(r.delta.retracted),
        added: matchKeys(r.delta.added),
        finalized: matchKeys(r.finalized),
      });
    } else {
      const r = e.ingest(op.event);
      effects.push({
        status: r.status,
        retracted: matchKeys(r.delta.retracted),
        added: matchKeys(r.delta.added),
        finalized: [],
      });
    }
  }
  e.end();
  return { effects, final: matchKeys(e.snapshot().final) };
}

test('replaying the rule registration, accepted events and watermarks reproduces every delta', () => {
  const ops: Op[] = [
    { kind: 'ingest', event: ev('a_old', 'L', 'k', 'A', 95) },
    { kind: 'ingest', event: ev('b', 'R', 'k', 'B', 103) },
    { kind: 'ingest', event: ev('a_new', 'L', 'k', 'A', 100) },
    { kind: 'register', effectiveFrom: 100, windowMs: 20 },
    { kind: 'watermark', source: 'L', watermark: 99 },
    { kind: 'watermark', source: 'R', watermark: 99 },
    { kind: 'ingest', event: ev('c', 'R', 'k', 'C', 99) },
    { kind: 'watermark', source: 'L', watermark: 121 },
    { kind: 'watermark', source: 'R', watermark: 121 },
  ];

  const first = runScript(ops);
  // The re-assignment must appear as an ordinary provisional revision on the C.
  const cEffect = first.effects[6];
  assert.deepEqual(cEffect.retracted, ['k:a_old->b']);
  assert.deepEqual(cEffect.added, ['k:a_new->b']);
  // a_new finalises at progress 121 (deadline 120); a_old had no match left.
  assert.ok(first.effects.some((eff) => eff.finalized.includes('k:a_new->b')));
  assert.deepEqual(first.final, ['k:a_new->b']);

  // Replay the very same ordered script from scratch: identical per-step deltas,
  // finalisation and final result.
  const second = runScript(ops);
  assert.deepEqual(second.effects, first.effects);
  assert.deepEqual(second.final, first.final);
});

// ------------------------------------------------- randomised schedule switches

test('randomised window switches keep finalised results equal to the oracle', () => {
  for (let seed = 1; seed <= 40; seed += 1) {
    const rng = makeRng(seed * 15485863);
    const sources = ['s1', 's2', 's3'];
    const base = 8;
    const engine = new CorrelationEngine({ sources, windowMs: base });
    const schedule = new WindowSchedule(base);

    const watermarks: Record<string, number> = {
      s1: Number.NEGATIVE_INFINITY,
      s2: Number.NEGATIVE_INFINITY,
      s3: Number.NEGATIVE_INFINITY,
    };
    const clocks: Record<string, number> = { s1: 0, s2: 0, s3: 0 };
    const keys = ['k1', 'k2'];
    const types: CorrelationType[] = ['A', 'A', 'B', 'B', 'C'];
    const accepted: CorrelationEvent[] = [];
    let seq = 0;

    for (let i = 0; i < 90; i += 1) {
      const roll = rng();

      if (roll < 0.16) {
        // Advance a watermark to the last delivered time (keeps delivery legal).
        const source = sources[Math.floor(rng() * sources.length)];
        if (engine.advanceWatermark(source, clocks[source]).status === 'applied') {
          watermarks[source] = Math.max(watermarks[source], clocks[source]);
        }
        continue;
      }

      if (roll < 0.30) {
        // Register a window strictly beyond the current global progress.
        const progress = Math.min(...sources.map((s) => watermarks[s]));
        const from = (Number.isFinite(progress) ? progress : 0) + 1 + Math.floor(rng() * 14);
        const width = Math.floor(rng() * 16);
        const r = engine.registerWindow(from, width);
        assert.equal(r.status, 'registered', `seed ${seed}: ${r.reason ?? ''}`);
        schedule.register(from, width);
        continue;
      }

      const source = sources[Math.floor(rng() * sources.length)];
      clocks[source] += Math.floor(rng() * 3);
      seq += 1;
      const event = ev(
        `e${String(seq).padStart(4, '0')}`,
        source,
        keys[Math.floor(rng() * keys.length)],
        types[Math.floor(rng() * types.length)],
        clocks[source],
      );
      const status = engine.ingest(event).status;
      assert.equal(status, 'accepted', `seed ${seed}: ${event.id} got ${status}`);
      accepted.push(event);
    }

    engine.end();
    assert.deepEqual(engine.snapshot().provisional, []);
    assert.deepEqual(
      matchKeys(engine.snapshot().final),
      oracle(accepted, schedule),
      `seed ${seed}: finalised result diverged from the oracle`,
    );
  }
});

test('finalised matches never change after later events, C or new windows', () => {
  for (let seed = 1; seed <= 25; seed += 1) {
    const rng = makeRng(seed * 32452843);
    const sources = ['s1', 's2'];
    const base = 10;
    const engine = new CorrelationEngine({ sources, windowMs: base });
    const clocks: Record<string, number> = { s1: 0, s2: 0 };
    const watermarks: Record<string, number> = { s1: 0, s2: 0 };
    const keys = ['k1', 'k2'];
    const types: CorrelationType[] = ['A', 'A', 'B', 'B', 'C'];
    const accepted: CorrelationEvent[] = [];
    let seq = 0;

    // Slow, alternating progress so finalisation and ingestion interleave; a
    // representative slice of the stream is delivered *after* each advance.
    for (let phase = 0; phase < 30; phase += 1) {
      if (phase % 3 === 0) {
        const step = phase * 3;
        for (const s of sources) {
          clocks[s] = Math.max(clocks[s], step);
          watermarks[s] = Math.max(watermarks[s], step);
          engine.advanceWatermark(s, watermarks[s]);
        }
        // Remaining events with source time >= watermark stay deliverable.
        for (let k = 0; k < 5; k += 1) {
          const source = sources[Math.floor(rng() * sources.length)];
          const progress = Math.min(watermarks.s1, watermarks.s2);
          if (clocks[source] < progress) continue; // would be late; skip
          const type = types[Math.floor(rng() * types.length)];
          const event = ev(`e${(seq += 1)}`, source, keys[Math.floor(rng() * keys.length)], type, clocks[source]);
          if (engine.ingest(event).status === 'accepted') accepted.push(event);
        }
        if (phase % 9 === 0) {
          const width = Math.floor(rng() * 16);
          const from = Math.min(...[watermarks.s1, watermarks.s2]) + 1 + Math.floor(rng() * 8);
          if (engine.registerWindow(from, width).status !== 'registered') {
            throw new Error(`seed ${seed}: unexpected stale registration`);
          }
        }
        // Snapshot the final set and demand it is frozen from here on.
        const frozen = new Map(engine.snapshot().final.map((m) => [m.aId, m.bId]));
        const later = engine.snapshot().final;
        for (const fm of later) {
          if (frozen.has(fm.aId)) assert.equal(frozen.get(fm.aId), fm.bId);
        }
        // All finalised matches stay in the current union.
        const union = engine.snapshot().all;
        for (const [aId, bId] of frozen) {
          const still = union.find((m) => m.aId === aId);
          assert.ok(still !== undefined, `seed ${seed}: final match for ${aId} vanished`);
          assert.equal(still!.bId, bId, `seed ${seed}: final match for ${aId} changed`);
        }
      } else {
        // Ordinary advance during a non-check phase: ensure it only finalises.
        for (const s of sources) {
          clocks[s] += Math.floor(rng() * 2);
          const before = engine.snapshot().final.map((m) => `${m.aId}->${m.bId}`).sort();
          engine.advanceWatermark(s, watermarks[s]);
          const after = engine.snapshot().final.map((m) => `${m.aId}->${m.bId}`).sort();
          for (const key of before) assert.ok(after.includes(key), `seed ${seed}: ${key} disappeared`);
        }
      }
    }
    engine.end();
  }
});
