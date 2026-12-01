'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { DeliveryError, ErrorCodes } = require('./errors');

/**
 * Local file-backed storage for message bodies.
 *
 * Each body is written exactly once, atomically (temp file + rename), so a
 * reader can never observe a half-written file. Bodies are reference counted:
 * `retain()` / `release()` bracket every reason the bytes must stay on disk,
 * and the file is unlinked when the last reference is dropped.
 */
class PayloadStore {
  /**
   * @param {object} options
   * @param {string} options.dir Directory holding the payload files.
   * @param {number} [options.chunkSize=65536] Default read chunk size.
   * @param {(error: Error) => void} [options.onError] Background unlink errors.
   */
  constructor({ dir, chunkSize = 64 * 1024, onError } = {}) {
    if (typeof dir !== 'string' || dir.length === 0) {
      throw new TypeError('PayloadStore requires a dir');
    }
    if (!Number.isInteger(chunkSize) || chunkSize <= 0) {
      throw new TypeError('chunkSize must be a positive integer');
    }
    this.dir = path.resolve(dir);
    this.chunkSize = chunkSize;
    /** @type {Map<string, {refs: number, removing: boolean}>} */
    this.entries = new Map();
    /** @type {Map<string, Promise<void>>} */
    this.removals = new Map();
    this.errors = [];
    this.onError = typeof onError === 'function' ? onError : () => {};
  }

  async init() {
    await fsp.mkdir(this.dir, { recursive: true });
  }

  /** Deterministic, path-safe file name for a payload id. */
  fileName(id) {
    return `${crypto.createHash('sha256').update(String(id)).digest('hex')}.payload`;
  }

  filePath(id) {
    return path.join(this.dir, this.fileName(id));
  }

  /**
   * Stores a body. Synchronous on purpose: publishing a header must never be
   * possible before the body is safely on disk.
   * @param {string} id
   * @param {string|Buffer|Uint8Array} bytes
   * @returns {number} byte length
   */
  put(id, bytes) {
    const key = String(id);
    if (this.entries.has(key)) {
      throw new DeliveryError(ErrorCodes.DUPLICATE_MESSAGE, `payload ${key} already stored`, {
        messageId: key,
      });
    }
    if (typeof bytes !== 'string' && !Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) {
      throw new DeliveryError(
        ErrorCodes.INVALID_ARGUMENT,
        'payload must be a string, Buffer, or Uint8Array',
      );
    }
    const buffer = typeof bytes === 'string' ? Buffer.from(bytes) : Buffer.from(bytes);
    fs.mkdirSync(this.dir, { recursive: true });
    const finalPath = this.filePath(key);
    const tmpPath = `${finalPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(tmpPath, buffer);
    fs.renameSync(tmpPath, finalPath);
    this.entries.set(key, { refs: 0, removing: false });
    return buffer.length;
  }

  has(id) {
    return this.entries.has(String(id));
  }

  isRemoving(id) {
    const entry = this.entries.get(String(id));
    return Boolean(entry && entry.removing);
  }

  /** Current reference count, for diagnostics and tests. */
  refs(id) {
    const entry = this.entries.get(String(id));
    return entry ? entry.refs : 0;
  }

  /** Adds a reference; false means the body is already being reclaimed. */
  retain(id) {
    const entry = this.entries.get(String(id));
    if (!entry || entry.removing) return false;
    entry.refs += 1;
    return true;
  }

  /** Drops a reference; the last one unlinks the file. */
  release(id) {
    const key = String(id);
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.refs -= 1;
    if (entry.refs > 0) return;
    if (entry.refs < 0) {
      entry.refs = 0;
      this.#report(new Error(`payload ${key} released more often than retained`));
      return;
    }
    entry.removing = true;
    const removal = (async () => {
      try {
        await fsp.unlink(this.filePath(key));
      } catch (error) {
        if (!error || error.code !== 'ENOENT') this.#report(error);
      } finally {
        this.entries.delete(key);
      }
    })();
    this.removals.set(key, removal);
  }

  /** Resolves once the body has been unlinked (or immediately if absent). */
  removed(id) {
    return this.removals.get(String(id)) || Promise.resolve();
  }

  /**
   * Opens a chunked read stream over the body. The caller must hold a retain.
   * @param {string} id
   * @param {{chunkSize?: number}} [options]
   * @returns {Promise<import('node:fs').ReadStream>}
   */
  async open(id, { chunkSize } = {}) {
    const key = String(id);
    const entry = this.entries.get(key);
    if (!entry || entry.removing) {
      throw new DeliveryError(ErrorCodes.PAYLOAD_GONE, `payload ${key} is no longer available`, {
        messageId: key,
      });
    }
    const size = chunkSize || this.chunkSize;
    if (!Number.isInteger(size) || size <= 0) {
      throw new DeliveryError(ErrorCodes.INVALID_ARGUMENT, 'chunkSize must be a positive integer');
    }
    const handle = await fsp.open(this.filePath(key), 'r');
    try {
      return handle.createReadStream({ highWaterMark: size });
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
  }

  async readAll(id, options) {
    const stream = await this.open(id, options);
    const parts = [];
    for await (const chunk of stream) parts.push(chunk);
    return Buffer.concat(parts);
  }

  async listFiles() {
    await this.init();
    const names = await fsp.readdir(this.dir);
    return names.filter((name) => name.endsWith('.payload')).sort();
  }

  #report(error) {
    this.errors.push(error);
    try {
      this.onError(error);
    } catch {
      // A diagnostic callback must never take the store down.
    }
  }
}

module.exports = { PayloadStore };
