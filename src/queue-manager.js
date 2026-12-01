/**
 * Queue manager / registry for temporary named queues with idle grace and
 * same-name rebuild semantics (CODE-217).
 *
 * The manager keeps, for every name:
 *
 * - `_current`: the newest created {@link QueueInstance} (the generation head);
 * - `_generations`: every instance ever created under the name, so late
 *   callbacks from an old generation still close over their own instance;
 * - `_generationSeq`: the per-name generation counter.
 *
 * Creation rules
 * --------------
 *
 * - `createQueue(name)` while the current head is still **open** is an
 *   idempotent declaration: the existing instance is returned (a reconnecting
 *   client uses `getQueue(name).subscribe(...)` to rejoin the grace window).
 * - After the head has ended (grace expired / explicit close / disposal),
 *   `createQueue(name)` immediately allocates the next generation with an
 *   empty backlog and fresh subscription map — clients may rebuild the same
 *   name instantly.
 * - `createQueue(name, { replace: true })` explicitly supersedes an open head
 *   (it is closed with reason `replaced`) and allocates the new generation.
 *
 * Callback ordering / isolation
 * -----------------------------
 *
 * Publish-receipt confirmations, unsubscribe acknowledgements and the
 * reclamation hook are posted through the {@link CallbackRouter} and the
 * injectable {@link Delivery} adapter, carrying `(name, generation)`. The
 * teardown sequence settles waiting gets and emits the synchronous
 * `queue:closed` fact BEFORE the reclaim callback is posted; with
 * {@link ManualDelivery} the old generation's callbacks can be held until
 * after the same-name rebuild is accepted and then flushed in order. Old
 * callback work only touches its own instance, so the new generation's
 * subscription relationships and backlog are governed solely by operations
 * accepted inside the new instance.
 *
 * @module temp-queue/queue-manager
 */

import { EventEmitter } from 'node:events';
import { QueueInstance, CloseReason } from './queue-instance.js';
import { CallbackRouter } from './callback-router.js';
import { MicrotaskDelivery } from './delivery.js';
import { RealScheduler } from './scheduler.js';
import { InvalidOptionError, InvalidQueueNameError } from './errors.js';

/** Default idle grace window for real-time usage (milliseconds). */
export const DEFAULT_GRACE_MS = 5_000;

/**
 * Validate a queue name: a non-empty string (whitespace-only rejected).
 * @param {*} name
 * @returns {string}
 */
export function validateQueueName(name) {
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new InvalidQueueNameError(name);
  }
  return name;
}

/** @param {*} value */
function normalizeGraceMs(value) {
  if (value === undefined) return DEFAULT_GRACE_MS;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new InvalidOptionError('graceMs', value, 'a non-negative finite number of milliseconds');
  }
  return value;
}

export class QueueManager extends EventEmitter {
  /**
   * @param {object} [options]
   * @param {number} [options.graceMs=5000] Default grace window for new
   *        queue generations (milliseconds); per-queue override via
   *        `createQueue(name, { graceMs })`.
   * @param {import('./scheduler.js').Scheduler} [options.scheduler] Timer /
   *        clock adapter. Defaults to {@link RealScheduler}; pass a
   *        `ManualScheduler` for deterministic tests.
   * @param {() => number} [options.now] Convenience clock for the default
   *        real scheduler (real timer delays still apply).
   * @param {import('./delivery.js').Delivery} [options.delivery] Callback
   *        delivery adapter. Defaults to `MicrotaskDelivery`; pass
   *        `ManualDelivery` to control callback timing.
   * @param {(info: ReclaimInfo) => void|Promise<void>} [options.onReclaim]
   *        Reclamation callback invoked (through the delivery plane) when an
   *        instance ends and its resources are to be reclaimed. Receives a
   *        generation-tagged snapshot.
   * @param {object} [options.receiptAdapter] Optional asynchronous publish
   *        receipt adapter: `confirm(message, ctx) => ack | Promise<ack>`.
   */
  constructor(options = {}) {
    super();
    this.setMaxListeners(0);

    if (options === null || typeof options !== 'object') {
      throw new InvalidOptionError('options', options, 'an object');
    }

    /** Default grace window. */
    this.graceMs = normalizeGraceMs(options.graceMs);

    /** Timer/clock adapter shared by all generations. */
    this.scheduler =
      options.scheduler ?? new RealScheduler(options.now === undefined ? {} : { now: options.now });
    if (!this.scheduler || typeof this.scheduler.now !== 'function' ||
        typeof this.scheduler.setTimeout !== 'function') {
      throw new InvalidOptionError('scheduler', options.scheduler, 'an object with now()/setTimeout()/clearTimeout()');
    }

    /** Callback delivery adapter. */
    this.delivery = options.delivery ?? new MicrotaskDelivery();
    if (!this.delivery || typeof this.delivery.schedule !== 'function') {
      throw new InvalidOptionError('delivery', options.delivery, 'a Delivery adapter with schedule()');
    }

    /** Optional async receipt adapter. */
    this._receiptAdapter = options.receiptAdapter ?? null;
    if (this._receiptAdapter !== null &&
        (typeof this._receiptAdapter !== 'object' ||
         typeof this._receiptAdapter.confirm !== 'function')) {
      throw new InvalidOptionError('receiptAdapter', options.receiptAdapter, 'an object with confirm(message, ctx)');
    }

    /** Reclamation hook. */
    this._onReclaim = options.onReclaim ?? null;
    if (this._onReclaim !== null && typeof this._onReclaim !== 'function') {
      throw new InvalidOptionError('onReclaim', options.onReclaim, 'a function');
    }

    /** Generation-scoped callback router. */
    this._router = new CallbackRouter({ delivery: this.delivery, manager: this });

    /** name -> newest instance (generation head, possibly closed). */
    this._current = new Map();
    /** name -> all instances created under the name, oldest first. */
    this._generations = new Map();
    /** name -> last assigned generation number. */
    this._generationSeq = new Map();

    /** Global id sequence for generated subscription ids. */
    this._subscriptionSequence = 0;
  }

  // -------------------------------------------------------------------------
  // Creation / lookup
  // -------------------------------------------------------------------------

  /**
   * Create (or idempotently return) a queue under `name`.
   *
   * @param {string} name Queue name (same name may be reused after the current
   *        head has ended to start a new generation).
   * @param {object} [options]
   * @param {number} [options.graceMs] Grace window for this generation.
   * @param {boolean} [options.replace=false] Close an open current head with
   *        reason `replaced` and allocate a fresh generation.
   * @returns {QueueInstance} The current generation instance.
   */
  createQueue(name, options = {}) {
    validateQueueName(name);
    if (options === null || typeof options !== 'object') {
      throw new InvalidOptionError('options', options, 'an object');
    }
    const replace = options.replace === true;
    const graceMs = options.graceMs === undefined ? this.graceMs : normalizeGraceMs(options.graceMs);

    const head = this._current.get(name);
    if (head && head.state === 'open') {
      if (!replace) {
        // Idempotent declaration / rejoining the live generation.
        return head;
      }
      head._close(CloseReason.REPLACED);
    }

    const generation = (this._generationSeq.get(name) ?? 0) + 1;
    this._generationSeq.set(name, generation);

    const queue = new QueueInstance(this, name, generation, { graceMs });
    this._current.set(name, queue);

    if (!this._generations.has(name)) {
      this._generations.set(name, []);
    }
    this._generations.get(name).push(queue);

    this.emit('queue:created', queue.snapshot());
    return queue;
  }

  /**
   * Return the currently **open** generation for `name`, or `undefined` when
   * the name has no live instance (e.g. its grace has expired and no rebuild
   * exists yet). Use this for reconnecting clients.
   * @param {string} name
   * @returns {QueueInstance | undefined}
   */
  getQueue(name) {
    const head = this._current.get(name);
    return head && head.state === 'open' ? head : undefined;
  }

  /**
   * Return the generation head regardless of state (may be a closed instance
   * whose late callbacks are still in flight).
   * @param {string} name
   * @returns {QueueInstance | null}
   */
  getQueueHead(name) {
    return this._current.get(name) ?? null;
  }

  /**
   * Whether an open queue exists under `name`.
   * @param {string} name
   * @returns {boolean}
   */
  hasQueue(name) {
    return this.getQueue(name) !== undefined;
  }

  /**
   * Snapshots of all currently open queue heads.
   * @returns {Array<object>}
   */
  listQueues() {
    return [...this._current.values()]
      .filter((queue) => queue.state === 'open')
      .map((queue) => queue.snapshot());
  }

  /**
   * Snapshots of every generation head (including closed ones).
   * @returns {Array<object>}
   */
  listAllHeads() {
    return [...this._current.values()].map((queue) => queue.snapshot());
  }

  /**
   * Generation history for a name, oldest first.
   * @param {string} name
   * @returns {Array<object>}
   */
  generationHistory(name) {
    return (this._generations.get(name) ?? []).map((queue) => queue.snapshot());
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /**
   * Explicitly close the current head of `name`.
   * @param {string} name
   * @returns {Promise<object|null>} The closure result, or `null` if unknown.
   */
  async closeQueue(name) {
    const head = this._current.get(name);
    if (!head) return null;
    return head._close(CloseReason.MANUAL);
  }

  /**
   * Close every open generation (reason `manager-disposed`). Closed instances
   * keep their routed callbacks; flush the delivery adapter afterwards if it
   * is manual.
   * @returns {Promise<{closedCount:number, closed:Array<object>}>}
   */
  async dispose() {
    const closed = [];
    for (const queue of [...this._current.values()]) {
      if (queue.state === 'open') {
        closed.push(queue._close(CloseReason.MANAGER_DISPOSED));
      }
    }
    return { closedCount: closed.length, closed };
  }

  // -------------------------------------------------------------------------
  // Internal callback plane (used by QueueInstance)
  // -------------------------------------------------------------------------

  /**
   * Post a generation-scoped callback through the router.
   * @param {Parameters<CallbackRouter['post']>[0]} record
   * @param {() => *} [work]
   * @returns {Promise<{record:object, value:*}>}
   * @private
   */
  _routeCallback(record, work = null) {
    return this._router.post(record, work);
  }

  /**
   * Called by a {@link QueueInstance} exactly once when it terminates.
   * Emits the synchronous `queue:closed` lifecycle fact and posts the
   * generation-tagged reclamation callback (hook + `queue:reclaimed` event)
   * through the delivery plane.
   * @param {QueueInstance} inst
   * @param {string} reason
   * @param {object} closure
   * @private
   */
  _onInstanceClosed(inst, reason, closure) {
    this.emit('queue:closed', inst.snapshot());

    /** @type {ReclaimInfo} */
    const info = {
      name: inst.name,
      generation: inst.generation,
      id: inst.id,
      reason,
      createdAt: inst.createdAt,
      closedAt: inst.closedAt,
      graceMs: inst.graceMs,
      backlogRemaining: inst.backlog.length,
      stats: { ...inst.stats },
      subscriberIdsAtClose: [...inst._subscribers.keys()],
      closure,
    };

    this._router.post(
      { kind: 'reclaim', name: inst.name, generation: inst.generation, detail: info },
      async () => {
        if (this._onReclaim) {
          await this._onReclaim(info);
        }
        this.emit('queue:reclaimed', info);
        return info;
      },
    );
  }
}

/**
 * Functional factory.
 * @param {object} [options] Same as {@link QueueManager} constructor.
 * @returns {QueueManager}
 */
export function createQueueManager(options) {
  return new QueueManager(options);
}

/**
 * @typedef {object} ReclaimInfo
 * @property {string} name
 * @property {number} generation
 * @property {string} id
 * @property {string} reason
 * @property {number} createdAt
 * @property {number|null} closedAt
 * @property {number} graceMs
 * @property {number} backlogRemaining
 * @property {{published:number, claimed:number, pushed:number}} stats
 * @property {string[]} subscriberIdsAtClose
 * @property {object} closure
 */

export default QueueManager;
