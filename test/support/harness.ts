/**
 * Test support: deterministic wall clocks, a controllable sleep barrier, and
 * state verification helpers. No real timers are needed for the core scenarios.
 */

import { setTimeout as delay } from 'node:timers/promises';

import type { OverflowWaitEvent, OverflowWaitOutcome } from '../../src/issuer.ts';
import type { Timestamp } from '../../src/hlc.ts';
import type { IssuanceRecord, PersistedState } from '../../src/state.ts';
import { compareTimestamps, interleave } from '../../src/hlc.ts';

/** A wall clock the test moves by hand. */
export class ManualClock {
  #now: number;

  constructor(initial: number) {
    this.#now = initial;
  }

  now = (): number => this.#now;

  set(value: number): number {
    this.#now = value;
    return this.#now;
  }

  advance(by: number): number {
    if (by < 0) throw new RangeError('use set() to move the clock backwards');
    this.#now += by;
    return this.#now;
  }

  /** Simulate a wall-clock rollback. */
  rollBack(by: number): number {
    if (by < 0) throw new RangeError('rollBack amount must be non-negative');
    this.#now = Math.max(0, this.#now - by);
    return this.#now;
  }
}

/**
 * An injectable sleep that blocks until the test explicitly releases it. Each
 * waiter is registered synchronously so tests can await a specific one.
 */
export class SleepGate {
  #waiters: Array<() => void> = [];
  readonly calls: number[] = [];

  sleep = (ms: number, signal?: AbortSignal): Promise<void> => {
    this.calls.push(ms);
    if (signal?.aborted) return Promise.reject(new AbortedError());
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const remove = (): void => {
        const index = this.#waiters.indexOf(release);
        if (index >= 0) this.#waiters.splice(index, 1);
      };
      const release = (): void => {
        if (settled) return;
        settled = true;
        remove();
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        remove();
        reject(new AbortedError());
      };
      this.#waiters.push(release);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  };

  get pendingSleepers(): number {
    return this.#waiters.length;
  }

  /** Resolve all (or exactly `count`) queued sleepers. */
  releaseAll(): number {
    const released = this.#waiters.length;
    for (const release of [...this.#waiters]) release();
    return released;
  }
}

export class AbortedError extends Error {
  constructor() {
    super('sleep aborted');
    this.name = 'AbortedError';
  }
}

/** Let the microtask/event-loop queue drain deterministically. */
export async function flush(times = 8): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await delay(0);
  }
}

/** Poll until `predicate` is true or throw after `attempts` flushes. */
export async function waitFor(
  predicate: () => boolean,
  label = 'condition',
  attempts = 200,
): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (predicate()) return;
    await delay(1);
  }
  throw new Error(`timed out waiting for ${label}`);
}

export interface CaptureFailure {
  readonly code: string;
  readonly error: Error;
}

/** Await a promise that must reject, returning the error. */
export async function failure(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected the promise to reject, but it resolved');
}

export function errorCode(error: Error): string | undefined {
  return (error as { code?: string }).code;
}

/** Assert the journal is strictly increasing and causally ordered. */
export function assertCausalJournal(state: PersistedState, logicalBits: number): void {
  const records = state.records;
  for (let index = 1; index < records.length; index += 1) {
    const previous = records[index - 1]!;
    const current = records[index]!;
    if (compareTimestamps(current.timestamp, previous.timestamp) <= 0) {
      throw new Error(
        `journal is not strictly increasing at seq ${current.seq}: ` +
          `${fmt(previous.timestamp)} then ${fmt(current.timestamp)}`,
      );
    }
    if (current.seq !== previous.seq + 1) {
      throw new Error(`journal sequence skipped at seq ${current.seq}`);
    }
    if (current.remote !== null) {
      if (compareTimestamps(current.timestamp, current.remote) <= 0) {
        throw new Error(
          `receive at seq ${current.seq} is not strictly greater than its remote ` +
            `${fmt(current.remote)}: got ${fmt(current.timestamp)}`,
        );
      }
    }
  }
  for (const record of records) {
    const encoded = interleave(record.timestamp, logicalBits).toString();
    if (record.interleaved !== encoded) {
      throw new Error(`seq ${record.seq} interleaved encoding mismatch`);
    }
  }
}

/** Assert no two journal entries carry the same timestamp. */
export function assertNoDuplicateTimestamps(records: readonly IssuanceRecord[]): void {
  const seen = new Set<string>();
  for (const record of records) {
    const key = `${record.timestamp.physical}:${record.timestamp.logical}`;
    if (seen.has(key)) throw new Error(`duplicate timestamp at seq ${record.seq}: ${key}`);
    seen.add(key);
  }
}

export function assertCausalOrder(a: Timestamp, b: Timestamp, label = ''): void {
  if (compareTimestamps(a, b) <= 0) {
    throw new Error(`${label} not strictly greater: ${fmt(a)} <= ${fmt(b)}`);
  }
}

export function fmt(timestamp: Timestamp | null): string {
  return timestamp === null ? 'null' : `(${timestamp.physical}, ${timestamp.logical})`;
}

export interface WaitLog {
  readonly starts: OverflowWaitEvent[];
  readonly ends: Array<{ event: OverflowWaitEvent; outcome: OverflowWaitOutcome }>;
  readonly commits: number[];
  readonly cancels: Array<'caller' | 'close'>;
}

export function makeHookLog(): { log: WaitLog; hooks: Record<string, unknown> } {
  const log: WaitLog = { starts: [], ends: [], commits: [], cancels: [] };
  const hooks = {
    onOverflowWaitStart: (event: OverflowWaitEvent) => log.starts.push(event),
    onOverflowWaitEnd: (event: OverflowWaitEvent, outcome: OverflowWaitOutcome) =>
      log.ends.push({ event, outcome }),
    onCommit: (record: IssuanceRecord) => log.commits.push(record.seq),
    onCancel: (reason: 'caller' | 'close') => log.cancels.push(reason),
  };
  return { log, hooks };
}
