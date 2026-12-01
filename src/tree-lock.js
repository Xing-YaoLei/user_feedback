import { LockCancelledError } from './errors.js';
import { normalizePath, pathToString, segmentsOverlap } from './path.js';

/** Accepted acquisition modes. */
export const Mode = Object.freeze({
  /** Shared access. Any number of shared readers may overlap. */
  Shared: 'shared',
  /** Exclusive maintenance access to a path and its whole subtree. */
  Maintenance: 'maintenance',
});

const DEFAULT_JOURNAL_LIMIT = 10_000;

/**
 * Validate a timeout option.
 *
 * @param {unknown} value
 * @returns {number}
 */
function checkTimeout(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError('timeout must be a finite, non-negative number');
  }
  return value;
}

/**
 * Validate and normalize an acquisition mode.
 *
 * @param {unknown} value
 * @returns {'shared' | 'maintenance'}
 */
function checkMode(value) {
  if (value !== Mode.Shared && value !== Mode.Maintenance) {
    throw new TypeError(
      `mode must be ${JSON.stringify(Mode.Shared)} or ` +
        `${JSON.stringify(Mode.Maintenance)}, received ${String(value)}`,
    );
  }
  return value;
}

/**
 * A granted right to access a path in a {@link TreeLock}.
 *
 * A credential covers exactly the path it was acquired for (with the
 * mode that was requested). Releasing it is idempotent. Cancelling a
 * request that has already been granted never revokes the credential.
 */
export class LockCredential {
  /**
   * @param {TreeLock} lock
   * @param {{ id: number, seq: number, path: string, mode: string, segments: readonly string[] }} request
   */
  constructor(lock, request) {
    /** @type {number} Monotonically increasing credential id. */
    this.id = request.id;
    /** @type {string} Canonical path string, for example `/a/b`. */
    this.path = request.path;
    /** @type {'shared' | 'maintenance'} */
    this.mode = request.mode;
    /** @type {readonly string[]} Normalized, frozen segment list. */
    this.segments = request.segments;

    this._lock = lock;
    this._released = false;
  }

  /** True once {@link LockCredential.release} has taken effect. */
  get released() {
    return this._released;
  }

  /**
   * Release the credential. Safe to call more than once: only the first
   * call has an effect and returns `true`.
   *
   * @returns {boolean}
   */
  release() {
    return this._lock.release(this);
  }

  toString() {
    return `LockCredential(${this.mode} ${this.path}${this._released ? ', released' : ''})`;
  }
}

/**
 * A segmented, tree-shaped resource lock with shared readers and
 * exclusive subtree maintenance.
 *
 * Semantics:
 *
 * - Paths are compared segment by segment. `/a/b` overlaps `/a`, `/a/b`
 *   and `/a/b/c`, but not `/a/bc`.
 * - Any number of shared requests may be held on overlapping paths.
 * - A maintenance request excludes every other holder whose path
 *   overlaps its path: descendants of the maintenance root, the root
 *   itself, and all ancestors (because an ancestor access touches the
 *   subtree being maintained).
 * - A maintenance request waits for shared holders already granted in
 *   its scope. While it waits, new overlapping shared requests are
 *   queued behind it, so a stream of readers cannot starve maintenance.
 * - Requests outside the maintenance scope (sibling subtrees) continue
 *   to be granted immediately and independently.
 * - Maintenance requests that overlap are granted in arrival order. A
 *   maintenance request never jumps ahead of an earlier overlapping
 *   request that is still pending.
 * - A pending request can be cancelled through an `AbortSignal` or a
 *   `timeout`. Cancellation only affects a request that has not been
 *   granted; an issued credential is never revoked by cancellation.
 *
 * Grant decisions happen synchronously when a request is submitted or
 * when a credential is released, which makes the grant order fully
 * deterministic under explicit, sequential test control.
 */
export class TreeLock {
  /**
   * @param {object} [options]
   * @param {Function} [options.setTimeout] Timer adapter used for timeouts.
   *   It receives `(callback, delayMs)` and returns a handle; defaults to
   *   the global timer. A fake clock may be injected for tests.
   * @param {Function} [options.clearTimeout] Matching timer-removal adapter.
   * @param {number} [options.journalLimit] Number of recent journal
   *   entries to retain (oldest entries are dropped first).
   */
  constructor(options = {}) {
    const {
      setTimeout: setTimeoutAdapter,
      clearTimeout: clearTimeoutAdapter,
      journalLimit = DEFAULT_JOURNAL_LIMIT,
    } = options;

    if (
      setTimeoutAdapter !== undefined &&
      typeof setTimeoutAdapter !== 'function'
    ) {
      throw new TypeError('setTimeout adapter must be a function');
    }
    if (
      clearTimeoutAdapter !== undefined &&
      typeof clearTimeoutAdapter !== 'function'
    ) {
      throw new TypeError('clearTimeout adapter must be a function');
    }
    if (!Number.isInteger(journalLimit) || journalLimit < 0) {
      throw new TypeError('journalLimit must be a non-negative integer');
    }

    this._setTimeout =
      setTimeoutAdapter ?? ((callback, delay) => setTimeout(callback, delay));
    this._clearTimeout =
      clearTimeoutAdapter ?? ((handle) => clearTimeout(handle));

    this._journalLimit = journalLimit;
    this._journal = [];
    this._sequence = 0;
    this._queue = [];
    this._holders = [];
    this._idleWaiters = [];
    this._pumping = false;
    this._repump = false;
  }

  /** Number of requests currently waiting. */
  get pendingCount() {
    return this._queue.length;
  }

  /** Number of credentials currently held. */
  get holderCount() {
    return this._holders.length;
  }

  /**
   * Request shared access to `path`.
   *
   * @param {string|string[]} path
   * @param {{ signal?: AbortSignal, timeout?: number }} [options]
   * @returns {Promise<LockCredential>}
   */
  read(path, options) {
    return this.acquire(path, { ...options, mode: Mode.Shared });
  }

  /**
   * Request exclusive maintenance access to `path` and its subtree.
   *
   * @param {string|string[]} path
   * @param {{ signal?: AbortSignal, timeout?: number }} [options]
   * @returns {Promise<LockCredential>}
   */
  maintain(path, options) {
    return this.acquire(path, { ...options, mode: Mode.Maintenance });
  }

  /**
   * Request a credential.
   *
   * The returned promise resolves with a {@link LockCredential} when the
   * request is granted. It rejects with {@link LockCancelledError} if the
   * request is cancelled (`signal` aborted or `timeout` expired) while it
   * is still waiting. Aborting after grant has no effect.
   *
   * @param {string|string[]} path
   * @param {{
   *   mode?: 'shared'|'maintenance',
   *   signal?: AbortSignal,
   *   timeout?: number,
   * }} [options]
   * @returns {Promise<LockCredential>}
   */
  acquire(path, options = {}) {
    const segments = normalizePath(path);
    const canonicalPath = pathToString(segments);
    const mode = checkMode(options.mode ?? Mode.Shared);
    const signal = options.signal;

    if (signal !== undefined && signal !== null) {
      if (
        (typeof signal !== 'object' && typeof signal !== 'function') ||
        typeof signal.addEventListener !== 'function'
      ) {
        throw new TypeError('signal must be an AbortSignal');
      }
    }

    const timeout =
      options.timeout === undefined ? null : checkTimeout(options.timeout);

    this._sequence += 1;
    const seq = this._sequence;

    if (signal !== undefined && signal !== null && signal.aborted) {
      const error = new LockCancelledError(
        `request for ${canonicalPath} was not submitted: signal is already aborted`,
        {
          path: canonicalPath,
          mode,
          reason: signal.reason,
        },
      );
      return Promise.reject(error);
    }

    return new Promise((resolve, reject) => {
      /** @type {any} */
      const request = {
        id: seq,
        seq,
        path: canonicalPath,
        mode,
        segments,
        status: 'pending',
        resolve,
        reject,
        timer: null,
        signal,
        onAbort: null,
      };

      this._queue.push(request);
      this._record('enqueue', request);

      if (timeout !== null) {
        request.timer = this._setTimeout(() => {
          request.timer = null;
          this._cancel(request, 'timeout');
        }, timeout);
      }

      if (signal !== undefined && signal !== null) {
        request.onAbort = () => {
          this._cancel(request, signal.reason ?? 'abort');
        };
        signal.addEventListener('abort', request.onAbort, { once: true });
      }

      this._pump();
    });
  }

  /**
   * Release a credential acquired from this lock. Equivalent to
   * `credential.release()`.
   *
   * @param {LockCredential} credential
   * @returns {boolean} `false` if it had already been released.
   */
  release(credential) {
    if (!(credential instanceof LockCredential)) {
      throw new TypeError(
        'release() expects a LockCredential returned by acquire()',
      );
    }
    if (credential._lock !== this) {
      throw new TypeError('credential belongs to a different TreeLock');
    }
    if (credential._released) {
      return false;
    }

    credential._released = true;
    const index = this._holders.indexOf(credential);
    if (index === -1) {
      // Defensive: should be impossible for a credential created here.
      return false;
    }
    this._holders.splice(index, 1);

    this._record('release', {
      seq: credential.id,
      id: credential.id,
      path: credential.path,
      mode: credential.mode,
    });

    this._pump();
    this._maybeIdle();
    return true;
  }

  /**
   * Inspect the queue and the currently held credentials. The returned
   * objects are plain copies; normalized paths are given as canonical
   * strings.
   *
   * @returns {{
   *   pending: Array<{ id: number, path: string, mode: string }>,
   *   holders: Array<{ id: number, path: string, mode: string }>,
   * }}
   */
  state() {
    return {
      pending: this._queue.map((request) => ({
        id: request.id,
        path: request.path,
        mode: request.mode,
      })),
      holders: this._holders.map((credential) => ({
        id: credential.id,
        path: credential.path,
        mode: credential.mode,
      })),
    };
  }

  /**
   * Deterministic record of what happened, oldest first, capped by
   * `journalLimit`. Events are `enqueue`, `grant`, `cancel` and
   * `release`. Every request and credential carries a unique `id`.
   *
   * @returns {Array<{
   *   seq: number, id: number, event: string, path: string,
   *   mode: string, reason?: unknown,
   * }>}
   */
  journal() {
    return this._journal.map((entry) => ({ ...entry }));
  }

  /**
   * Resolve once there are no pending requests and no held credentials.
   *
   * @returns {Promise<void>}
   */
  whenIdle() {
    if (this._isIdle()) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this._idleWaiters.push(resolve);
    });
  }

  /** @private */
  _isIdle() {
    return this._queue.length === 0 && this._holders.length === 0;
  }

  /** @private */
  _maybeIdle() {
    if (!this._isIdle()) {
      return;
    }
    const waiters = this._idleWaiters;
    this._idleWaiters = [];
    for (const resolve of waiters) {
      resolve();
    }
  }

  /** @private */
  _record(event, details) {
    if (this._journalLimit === 0) {
      return;
    }
    const entry = {
      seq: details.seq,
      id: details.id,
      event,
      path: details.path,
      mode: details.mode,
    };
    if (details.reason !== undefined) {
      entry.reason = details.reason;
    }
    this._journal.push(entry);
    if (this._journal.length > this._journalLimit) {
      this._journal.splice(0, this._journal.length - this._journalLimit);
    }
  }

  /** @private */
  _cleanupRequest(request) {
    if (request.timer !== null) {
      this._clearTimeout(request.timer);
      request.timer = null;
    }
    if (request.signal !== undefined && request.signal !== null) {
      if (request.onAbort !== null) {
        request.signal.removeEventListener('abort', request.onAbort);
      }
      request.onAbort = null;
    }
  }

  /**
   * Cancel a request that is still waiting. Credentials that have already
   * been granted are left untouched.
   *
   * @private
   * @returns {boolean}
   */
  _cancel(request, reason) {
    if (request.status !== 'pending') {
      return false;
    }

    request.status = 'cancelled';
    const index = this._queue.indexOf(request);
    if (index !== -1) {
      this._queue.splice(index, 1);
    }
    this._cleanupRequest(request);
    this._record('cancel', {
      seq: request.seq,
      id: request.id,
      path: request.path,
      mode: request.mode,
      reason,
    });

    const error = new LockCancelledError(
      `request for ${request.path} was cancelled while waiting`,
      {
        path: request.path,
        mode: request.mode,
        reason,
      },
    );
    request.reject(error);

    this._pump();
    this._maybeIdle();
    return true;
  }

  /**
   * Two holders only conflict when at least one of them is a maintenance
   * credential. Any number of shared credentials may overlap; a
   * maintenance credential conflicts with every overlapping holder,
   * including shared ancestors and shared descendants.
   *
   * @private
   */
  _holderConflicts(request) {
    return this._holders.some(
      (credential) =>
        segmentsOverlap(credential.segments, request.segments) &&
        (request.mode === Mode.Maintenance ||
          credential.mode === Mode.Maintenance),
    );
  }

  /** @private */
  _grant(request) {
    request.status = 'granted';
    this._cleanupRequest(request);

    const credential = new LockCredential(this, request);
    this._holders.push(credential);
    this._record('grant', request);
    request.resolve(credential);
  }

  /** @private */
  _pump() {
    if (this._pumping) {
      this._repump = true;
      return;
    }

    this._pumping = true;
    try {
      do {
        this._repump = false;
        this._pumpPass();
      } while (this._repump);
    } finally {
      this._pumping = false;
    }

    this._maybeIdle();
  }

  /**
   * One deterministic scan over the queue, in arrival order. Earlier
   * pending requests act as barriers so that later requests cannot jump
   * the line:
   *
   * - a shared request is blocked by an earlier pending maintenance
   *   request that overlaps it (and by any conflicting holder);
   * - a maintenance request is blocked by any earlier pending request
   *   that overlaps it (and by any conflicting holder).
   *
   * Requests that do not overlap a barrier are granted immediately, which
   * lets independent sibling subtrees make progress while maintenance
   * elsewhere waits.
   *
   * @private
   */
  _pumpPass() {
    /** @type {readonly string[][]} */
    const earlierPending = [];
    /** @type {readonly string[][]} */
    const earlierPendingMaintenance = [];

    let index = 0;
    while (index < this._queue.length) {
      const request = this._queue[index];

      if (request.status !== 'pending') {
        // Defensive: settle removes entries, but never leave stale ones.
        this._queue.splice(index, 1);
        continue;
      }

      const holderConflict = this._holderConflicts(request);
      let blocked;

      if (request.mode === Mode.Maintenance) {
        blocked =
          holderConflict ||
          earlierPending.some((segments) =>
            segmentsOverlap(segments, request.segments),
          );
      } else {
        blocked =
          holderConflict ||
          earlierPendingMaintenance.some((segments) =>
            segmentsOverlap(segments, request.segments),
          );
      }

      if (blocked) {
        earlierPending.push(request.segments);
        if (request.mode === Mode.Maintenance) {
          earlierPendingMaintenance.push(request.segments);
        }
        index += 1;
        continue;
      }

      this._queue.splice(index, 1);
      this._grant(request);
      // Do not advance: the next request slid into this position.
    }
  }
}
