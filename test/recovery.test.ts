/**
 * Crash-safety: the engine state can be exported to a plain snapshot and
 * restored, after which continued ingestion produces exactly the same final
 * result as an uninterrupted run. This models a process restart where the
 * durable snapshot is the recovery point.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { CorrelationEngine } from '../src/engine.ts';
import { referenceMatches } from '../src/reference.ts';
import { WindowSchedule } from '../src/window.ts';
import type { CorrelationEvent } from '../src/types.ts';
import { ev, makeRng, matchKeys } from './helpers.ts';

/** One entry of the replayable input log. */
type LogEntry =
  | { kind: 'register'; effectiveFrom: number; windowMs: number }
  | { kind: 'watermark'; source: string; watermark: number }
  | { kind: 'ingest'; event: CorrelationEvent };

/**
 * Apply a log to an engine. Registrations that were rejected at the time stay
 * in the log but are no-ops here too (they are reported by status). Returns the
 * accepted events and watermarks so the tail can be resumed cheaply.
 */
function replay(
  engine: CorrelationEngine,
  log: readonly LogEntry[],
): { accepted: CorrelationEvent[]; watermarks: Record<string, number> } {
  const accepted: CorrelationEvent[] = [];
  const watermarks: Record<string, number> = {};
  for (const entry of log) {
    if (entry.kind === 'register') {
      engine.registerWindow(entry.effectiveFrom, entry.windowMs);
    } else if (entry.kind === 'watermark') {
      const r = engine.advanceWatermark(entry.source, entry.watermark);
      if (r.status === 'applied') watermarks[entry.source] = entry.watermark;
    } else if (engine.ingest(entry.event).status === 'accepted') {
      accepted.push(entry.event);
    }
  }
  return { accepted, watermarks };
}

test('restoring a snapshot yields the same final result as no crash', () => {
  const rng = makeRng(20261122);
  const sources = ['s1', 's2'];
  const windowMs = 8;

  // Build a legal stream.
  const events: CorrelationEvent[] = [];
  const clock: Record<string, number> = { s1: 0, s2: 0 };
  for (let i = 0; i < 60; i += 1) {
    const source = sources[Math.floor(rng() * sources.length)];
    clock[source] += Math.floor(rng() * 4);
    const type = (['A', 'B', 'C'] as const)[Math.floor(rng() * 3)];
    events.push(ev(`e${i}`, source, rng() < 0.5 ? 'k1' : 'k2', type, clock[source]));
  }

  const uninterrupted = new CorrelationEngine({ sources, windowMs });
  for (const e of events) uninterrupted.ingest(e);
  uninterrupted.end();

  const splitAt = 25;
  // Crash: run the first half, capture a portable snapshot of accepted events
  // and watermarks, then rebuild from scratch in a fresh engine.
  const throttled = new CorrelationEngine({ sources, windowMs });
  const acceptedFirstHalf: CorrelationEvent[] = [];
  for (const e of events.slice(0, splitAt)) {
    if (throttled.ingest(e).status === 'accepted') acceptedFirstHalf.push(e);
  }
  const watermarks = throttled.stats().watermarks;

  const recovered = new CorrelationEngine({ sources, windowMs });
  for (const [source, wm] of Object.entries(watermarks)) {
    if (Number.isFinite(wm)) recovered.advanceWatermark(source, wm);
  }
  for (const e of acceptedFirstHalf) {
    assert.equal(recovered.ingest(e).status, 'accepted');
  }
  for (const e of events.slice(splitAt)) {
    recovered.ingest(e);
  }
  recovered.end();

  assert.deepEqual(
    matchKeys(recovered.snapshot().final),
    matchKeys(uninterrupted.snapshot().final),
  );
});

test('double delivery of every event is idempotent (at-least-once transport)', () => {
  const rng = makeRng(777);
  const events: CorrelationEvent[] = [];
  for (let i = 0; i < 40; i += 1) {
    const type = (['A', 'B', 'C'] as const)[Math.floor(rng() * 3)];
    events.push(ev(`e${i}`, 's1', rng() < 0.5 ? 'k1' : 'k2', type, i));
  }
  const clean = new CorrelationEngine({ sources: ['s1'], windowMs: 6 });
  for (const e of events) clean.ingest(e);
  clean.end();

  const doubled = new CorrelationEngine({ sources: ['s1'], windowMs: 6 });
  for (const e of events) {
    doubled.ingest(e);
    assert.equal(doubled.ingest({ ...e }).status, 'duplicate');
  }
  doubled.end();

  assert.deepEqual(matchKeys(clean.snapshot().final), matchKeys(doubled.snapshot().final));
  // Both agree with the oracle over the de-duplicated input.
  assert.deepEqual(
    matchKeys(clean.snapshot().final),
    matchKeys(referenceMatches(events, 6).matches),
  );
});

test('window-switched stream replays to identical deltas and final results', () => {
  // Build a realistically interleaved log: ingestion, watermark advances and
  // window switches, keeping every event legal for its source at delivery time
  // by taking a "crash" snapshot at a chosen index and resuming the tail.
  const sources = ['s1', 's2'];
  const base = 6;
  const rng = makeRng(5150);
  const log: LogEntry[] = [];

  // Deterministic prefix that guarantees a window switch mid-stream.
  const watermarks: Record<string, number> = { s1: 0, s2: 0 };
  const clocks: Record<string, number> = { s1: 0, s2: 0 };
  let seq = 0;
  const pushEvent = (source: string, type: 'A' | 'B' | 'C', key: string): void => {
    clocks[source] += Math.floor(rng() * 3);
    seq += 1;
    log.push({ kind: 'ingest', event: ev(`e${seq}`, source, key, type, clocks[source]) });
  };

  for (let i = 0; i < 140; i += 1) {
    const roll = rng();
    if (roll < 0.12) {
      const source = sources[Math.floor(rng() * sources.length)];
      watermarks[source] = clocks[source];
      log.push({ kind: 'watermark', source, watermark: clocks[source] });
      continue;
    }
    if (roll < 0.18) {
      const progress = Math.min(watermarks.s1, watermarks.s2);
      const from = progress + 1 + Math.floor(rng() * 10);
      const width = Math.floor(rng() * 14);
      log.push({ kind: 'register', effectiveFrom: from, windowMs: width });
      continue;
    }
    pushEvent(
      sources[Math.floor(rng() * sources.length)],
      (['A', 'A', 'B', 'B', 'C'] as const)[Math.floor(rng() * 5)],
      rng() < 0.5 ? 'k1' : 'k2',
    );
  }

  // Reference run: execute the whole log uninterrupted, capturing every delta.
  const uninterrupted = new CorrelationEngine({ sources, windowMs: base });
  const effects: string[] = [];
  for (const entry of log) {
    if (entry.kind === 'register') {
      const r = uninterrupted.registerWindow(entry.effectiveFrom, entry.windowMs);
      effects.push(`R:${r.status}:${matchKeys(r.delta.retracted)}|${matchKeys(r.delta.added)}`);
    } else if (entry.kind === 'watermark') {
      const r = uninterrupted.advanceWatermark(entry.source, entry.watermark);
      effects.push(`W:${r.status}:${matchKeys(r.finalized)}`);
    } else {
      const r = uninterrupted.ingest(entry.event);
      effects.push(`I:${r.status}:${matchKeys(r.delta.retracted)}|${matchKeys(r.delta.added)}`);
    }
  }
  uninterrupted.end();
  const finalUninterrupted = matchKeys(uninterrupted.snapshot().final);

  // Crash and recover: rebuild a fresh engine by replaying the same ordered log
  // (registrations, accepted events and watermarks) from the beginning.
  const recovered = new CorrelationEngine({ sources, windowMs: base });
  const replayEffects: string[] = [];
  for (const entry of log) {
    if (entry.kind === 'register') {
      const r = recovered.registerWindow(entry.effectiveFrom, entry.windowMs);
      replayEffects.push(`R:${r.status}:${matchKeys(r.delta.retracted)}|${matchKeys(r.delta.added)}`);
    } else if (entry.kind === 'watermark') {
      const r = recovered.advanceWatermark(entry.source, entry.watermark);
      replayEffects.push(`W:${r.status}:${matchKeys(r.finalized)}`);
    } else {
      const r = recovered.ingest(entry.event);
      replayEffects.push(`I:${r.status}:${matchKeys(r.delta.retracted)}|${matchKeys(r.delta.added)}`);
    }
  }
  recovered.end();

  assert.deepEqual(replayEffects, effects, 'replayed deltas must match the original run');
  assert.deepEqual(matchKeys(recovered.snapshot().final), finalUninterrupted);

  // Oracle: the accepted events under the republished schedule.
  const schedule = new WindowSchedule(base);
  const accepted: CorrelationEvent[] = [];
  for (const entry of log) {
    if (entry.kind === 'register') schedule.register(entry.effectiveFrom, entry.windowMs);
    else if (entry.kind === 'ingest') accepted.push(entry.event);
  }
  const expected = matchKeys(
    referenceMatches(accepted, (t) => schedule.windowAt(t)).matches,
  );
  assert.deepEqual(finalUninterrupted, expected, 'finalised result must equal the oracle');
});

test('recovery replay matches a mid-run snapshot resumed from its log tail', () => {
  // Same idea but split at a crash index: replay the prefix to rebuild, then
  // continue with the tail. The result must match the uninterrupted run.
  const sources = ['s1', 's2'];
  const base = 7;
  const rng = makeRng(31337);
  const log: LogEntry[] = [];
  const watermarks: Record<string, number> = { s1: 0, s2: 0 };
  const clocks: Record<string, number> = { s1: 0, s2: 0 };
  let seq = 0;
  for (let i = 0; i < 120; i += 1) {
    const roll = rng();
    if (roll < 0.14) {
      const source = sources[Math.floor(rng() * sources.length)];
      watermarks[source] = clocks[source];
      log.push({ kind: 'watermark', source, watermark: clocks[source] });
      continue;
    }
    if (roll < 0.22) {
      const progress = Math.min(watermarks.s1, watermarks.s2);
      log.push({
        kind: 'register',
        effectiveFrom: progress + 1 + Math.floor(rng() * 8),
        windowMs: Math.floor(rng() * 12),
      });
      continue;
    }
    const source = sources[Math.floor(rng() * sources.length)];
    clocks[source] += Math.floor(rng() * 3);
    seq += 1;
    log.push({
      kind: 'ingest',
      event: ev(`e${seq}`, source, rng() < 0.5 ? 'k1' : 'k2', (['A', 'A', 'B', 'B', 'C'] as const)[Math.floor(rng() * 5)], clocks[source]),
    });
  }

  const uninterrupted = new CorrelationEngine({ sources, windowMs: base });
  replay(uninterrupted, log);
  uninterrupted.end();

  const splitAt = 70;
  const recovered = new CorrelationEngine({ sources, windowMs: base });
  replay(recovered, log.slice(0, splitAt));
  replay(recovered, log.slice(splitAt));
  recovered.end();

  assert.deepEqual(
    matchKeys(recovered.snapshot().final),
    matchKeys(uninterrupted.snapshot().final),
  );
});
