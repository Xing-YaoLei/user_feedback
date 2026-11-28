/**
 * Durable state boundary. The issuer only ever calls `write` with a complete
 * snapshot; a store must make that snapshot durable before resolving.
 */

import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';

import type { PersistedState } from './state.ts';
import { ClockWriteError } from './errors.ts';

export interface ClockStore {
  /** Raw persisted JSON, or `null` if nothing has been persisted yet. */
  read(): Promise<unknown>;
  /** Persist a full snapshot durably. Rejection means the write did not land. */
  write(state: PersistedState): Promise<void>;
}

export interface FileClockStoreOptions {
  /** Directory holding the state file; created if missing. */
  readonly directory: string;
  /** File name inside `directory`. Defaults to `hlc-state.json`. */
  readonly fileName?: string;
}

/**
 * Atomic file store: serialize to a sibling temp file, fsync it, then rename
 * over the target. A crash yields either the old or the new snapshot, never a
 * torn file. Failed writes leave the previous snapshot untouched.
 */
export class FileClockStore implements ClockStore {
  readonly path: string;
  readonly #directory: string;
  readonly #fileName: string;

  constructor(options: FileClockStoreOptions) {
    this.#directory = options.directory;
    this.#fileName = options.fileName ?? 'hlc-state.json';
    this.path = join(this.#directory, this.#fileName);
  }

  async read(): Promise<unknown> {
    try {
      const text = await readFile(this.path, 'utf8');
      return JSON.parse(text) as unknown;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return null;
      throw new ClockWriteError(`could not read clock state at ${this.path}`, { cause: error });
    }
  }

  async write(state: PersistedState): Promise<void> {
    const nonce = `${process.pid}-${randomBytes(6).toString('hex')}`;
    const tempPath = `${this.path}.${nonce}.tmp`;
    let handle: Awaited<ReturnType<typeof open>> | null = null;
    try {
      await mkdir(dirname(this.path), { recursive: true });
      handle = await open(tempPath, 'wx', 0o600);
      await handle.writeFile(`${JSON.stringify(state)}\n`, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      await rename(tempPath, this.path);
      await syncDirectory(dirname(this.path));
    } catch (error) {
      if (handle !== null) {
        await handle.close().catch(() => undefined);
      }
      await rm(tempPath, { force: true }).catch(() => undefined);
      throw new ClockWriteError(`could not write clock state at ${this.path}`, { cause: error });
    }
  }
}

async function syncDirectory(directory: string): Promise<void> {
  // Best effort: not all platforms allow fsync on a directory.
  try {
    const handle = await open(directory, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    /* ignore */
  }
}

export interface MemoryClockStoreOptions {
  /** Optional mutation hook: throw to simulate a failed write. */
  readonly onWrite?: (snapshot: PersistedState) => void;
  /** Optional hook run after a snapshot is stored. */
  readonly afterWrite?: (snapshot: PersistedState) => void;
}

/**
 * In-memory store used by tests and by embedders that persist elsewhere.
 * Snapshots are deep-cloned so callers cannot mutate stored history.
 */
export class MemoryClockStore implements ClockStore {
  #snapshot: PersistedState | null;
  readonly writes: string[] = [];
  readonly #onWrite: ((snapshot: PersistedState) => void) | undefined;
  readonly #afterWrite: ((snapshot: PersistedState) => void) | undefined;

  constructor(initial: PersistedState | null = null, options: MemoryClockStoreOptions = {}) {
    this.#snapshot = initial === null ? null : structuredClone(initial);
    this.#onWrite = options.onWrite;
    this.#afterWrite = options.afterWrite;
  }

  async read(): Promise<unknown> {
    return this.#snapshot === null ? null : structuredClone(this.#snapshot);
  }

  async write(state: PersistedState): Promise<void> {
    this.#onWrite?.(state);
    this.#snapshot = structuredClone(state);
    this.writes.push(JSON.stringify(state));
    this.#afterWrite?.(state);
  }

  /** Current stored snapshot, cloned. */
  snapshot(): PersistedState | null {
    return this.#snapshot === null ? null : structuredClone(this.#snapshot);
  }
}
