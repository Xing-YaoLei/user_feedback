/**
 * Storage adapters for broker state.
 *
 * A store is a tiny key/state interface:
 *   - `load(): object | null`   read the last persisted state
 *   - `save(state: object): void`  atomically persist the whole state
 *
 * The broker treats the state as plain JSON-serializable data, which makes
 * restart recovery straightforward.
 */

import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';

/**
 * In-memory store. State lives for the lifetime of the broker instance.
 * Useful for unit tests and ephemeral processes.
 */
export class MemoryStore {
  /**
   * @param {object|null} [initialState] optional preloaded state
   */
  constructor(initialState = null) {
    this._state = initialState === null ? null : structuredClone(initialState);
  }

  load() {
    return this._state === null ? null : structuredClone(this._state);
  }

  save(state) {
    this._state = structuredClone(state);
  }
}

/**
 * JSON-file store with atomic replacement.
 *
 * Every `save` writes a sibling temp file and renames it over the target, so a
 * crash mid-write never leaves a half-written `broker-state.json`. The data
 * directory is created recursively on construction.
 */
export class JsonFileStore {
  /**
   * @param {string} dataDir directory that holds the state file
   * @param {object} [options]
   * @param {string} [options.fileName='broker-state.json'] state file name
   */
  constructor(dataDir, { fileName = 'broker-state.json' } = {}) {
    if (typeof dataDir !== 'string' || dataDir.length === 0) {
      throw new TypeError('JsonFileStore requires a data directory path');
    }
    this.dataDir = dataDir;
    this.fileName = fileName;
    this.filePath = join(dataDir, fileName);
    this.tmpPath = `${this.filePath}.tmp-${process.pid}`;
    mkdirSync(dataDir, { recursive: true });
  }

  load() {
    let raw;
    try {
      raw = readFileSync(this.filePath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      throw err;
    }
    return JSON.parse(raw);
  }

  save(state) {
    // Serialize first so a non-JSON-serializable payload fails before touching
    // the temp file.
    const data = JSON.stringify(state, null, 2);
    writeFileSync(this.tmpPath, data, 'utf8');
    renameSync(this.tmpPath, this.filePath);
  }
}
