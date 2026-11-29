/**
 * Timed-override reservation parsing.
 *
 * A reservation names an *existing* layer, a path, a value, and the half-open
 * window `[start, end)` on the caller's clock. Reservations are registered in
 * advance: a reservation whose window has already begun cannot be added,
 * because that would rewrite history rather than schedule the future.
 *
 * Windows for the same `(layer, path)` pair must not overlap; two windows that
 * merely touch (`[0, 10)` and `[10, 20)`) are disjoint and therefore allowed.
 */

import type { LayerInputValue, TimedOverride, TimedOverrideSpec } from './types.ts';
import { normalizeEntry } from './layers.ts';

/** Internal storage form; identical in shape to the public `TimedOverride`. */
export type StoredOverride = TimedOverride;

const START_KEYS = ['start', 'from', 'startsAt', 'begin', 'activateAt'] as const;
const END_KEYS = ['end', 'to', 'endsAt', 'expireAt', 'until'] as const;

function pickNumber(
  spec: TimedOverrideSpec,
  keys: readonly string[],
  where: string,
  label: 'start' | 'end',
): number {
  for (const key of keys) {
    if (!Object.hasOwn(spec as object, key)) continue;
    const value = (spec as Record<string, unknown>)[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new TypeError(`${where}: ${label} (${key}) must be a finite number`);
    }
    return value;
  }
  throw new TypeError(`${where}: ${label} is required`);
}

/** True when two half-open windows `[aStart, aEnd)` and `[bStart, bEnd)` share time. */
export function intervalsOverlap(
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number,
): boolean {
  return aStart < bEnd && bStart < aEnd;
}

function cloneAndFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const copy = value.map((item) => cloneAndFreeze(item));
    return Object.freeze(copy) as unknown as T;
  }
  const source = value as Record<string, unknown>;
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(source)) copy[key] = cloneAndFreeze(source[key]);
  return Object.freeze(copy) as T;
}

/**
 * Validates one reservation against the evaluator's current layers, clock and
 * already-registered reservations. Throws before any state is touched.
 */
export function parseOverride(
  spec: TimedOverrideSpec,
  id: string,
  where: string,
  clock: number,
  existing: readonly StoredOverride[],
  hasLayer: (layerId: string) => boolean,
): StoredOverride {
  if (typeof spec !== 'object' || spec === null || Array.isArray(spec)) {
    throw new TypeError(`${where}: override must be an object`);
  }

  const rawLayer = (spec as { layer?: unknown }).layer ?? (spec as { layerId?: unknown }).layerId;
  if (typeof rawLayer !== 'string' || rawLayer.length === 0) {
    throw new TypeError(`${where}: override requires a non-empty layer id`);
  }
  if (!hasLayer(rawLayer)) {
    throw new RangeError(`${where}: unknown layer "${rawLayer}"`);
  }

  const path = (spec as { path?: unknown }).path;
  if (typeof path !== 'string' || path.length === 0) {
    throw new TypeError(`${where}: override requires a non-empty path`);
  }

  if (!Object.hasOwn(spec as object, 'value')) {
    throw new TypeError(`${where}: override requires a value`);
  }
  const rawValue = (spec as { value?: unknown }).value;
  // Validate eagerly so a malformed value fails at registration, not when the
  // window later opens and a reader happens to touch the path.
  normalizeEntry(rawValue, `${where}.value`);

  const start = pickNumber(spec, START_KEYS, where, 'start');
  const end = pickNumber(spec, END_KEYS, where, 'end');
  if (end <= start) {
    throw new RangeError(`${where}: end (${end}) must be after start (${start})`);
  }
  if (start <= clock) {
    throw new RangeError(
      `${where}: reservations must be registered in advance; start (${start}) is not after the current clock (${clock})`,
    );
  }

  for (const other of existing) {
    if (other.layer !== rawLayer || other.path !== path) continue;
    if (intervalsOverlap(start, end, other.start, other.end)) {
      throw new RangeError(
        `${where}: reservation [${start}, ${end}) overlaps "${other.id}" [${other.start}, ${other.end}) on ${rawLayer}/${path}`,
      );
    }
  }

  return {
    id,
    layer: rawLayer,
    path,
    value: cloneAndFreeze(rawValue) as LayerInputValue,
    start,
    end,
  };
}

/** Public projection of a stored reservation (defensive copy). */
export function describeOverride(override: StoredOverride): TimedOverride {
  return {
    id: override.id,
    layer: override.layer,
    path: override.path,
    value: cloneAndFreeze(override.value),
    start: override.start,
    end: override.end,
  };
}

/** True when `clock` falls inside the half-open window. */
export function isActive(override: StoredOverride, clock: number): boolean {
  return override.start <= clock && clock < override.end;
}
