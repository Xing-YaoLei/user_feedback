/**
 * A single queue *instance* — one generation of a named temporary queue.
 *
 * Lifecycle / grace state machine
 * -------------------------------
 *
 * ```
 *   create ──▶ idle ──subscribe──▶ serving ◀──subscribe (reconnect)──┐
 *                                    │                                │
 *                                    │ last subscriber leaves         │ cancel grace
 *                                    ▼                                │ (revoke reclaim)
 *                                  grace ──graceMs elapses──▶ closed  │
 *                                    │                                │
 *                                    └──────── subscribe ─────────────┘
 *   closed is terminal: waiting get() calls settle with `{ outcome:'closed' }`;
 *   publish/subscribe on the stale instance throw QueueClosedError.
 * ```
 *
 * The grace timer is armed **only** by the transition `subscribers.size -> 0`
 * caused by the last active subscription leaving. A reconnecting
 * subscription accepted while `phase === 'grace'` cancels the timer and
 * revokes that pending reclamation; a later leave arms a brand-new full
 * grace window (the deadline is recomputed from the new leave time).
 *
 * Each instance is bound to `(name, generation)`; a same-name rebuild creates
 * a brand-new instance with `generation + 1` and its own FIFO backlog and
 * subscription map.
 *
 * @module temp-queue/queue-instance
 */

import { EventEmitter } from 'node:events';
import { Subscription } from './subscription.js';
import { InvalidOptionError, QueueClosedError, SubscriptionExistsError } from './errors.js';

/** Instance open/closed state. */
export const QueueState = Object.freeze({
  OPEN: 'open',
  CLOSED: 'closed',
});

/** Finer-grained phase while {@link QueueState.OPEN}. */
export const QueuePhase = Object.freeze({
  /** Open, zero subscribers, no grace timer (freshly created / never left). */
  IDLE: 'idle',
  /** Open with at least one active subscriber. */
  SERVING: 'serving',
  /** Open, zero subscribers, grace timer running. */
  GRACE: 'grace',
  /** Terminal. */
  CLOSED: 'closed',
});

/** Why an instance ended. */
export const CloseReason = Object.freeze({
  /** The idle-grace deadline elapsed with no reconnect. */
  GRACE_EXPIRED: 'grace-expired',
  /** Explicit `queue.close()` / `manager.closeQueue()`. */
  MANUAL: 'manual',
  /** A same-name `createQueue(name, { replace: true })` superseded it. */
  REPLACED: 'replaced',
  /** `manager.dispose()` shut the manager down. */
  MANAGER_DISPOSED: 'manager-disposed',
});

/** Discriminated outcomes of {@link QueueInstance#get}. */
export const GetOutcome = Object.freeze({
  MESSAGE: 'message',
  CLOSED: 'closed',
  TIMEOUT: 'timeout',
  ABORTED: 'aborted',
});

function validateNonNegativeFinite(value, optionName) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new InvalidOptionError(optionName, value, 'a non-negative finite number of milliseconds');
  }
  return value;
}

function validatePositiveFinite(value, optionName) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new InvalidOptionError(optionName, value, 'a positive finite number');
  }
  return value;
}

/**
 * One generation of a named temporary queue.
 *
 * Emits (on the instance itself): `subscribe`, `unsubscribe`,
 * `unsubscribe:ack`, `grace:armed`, `grace:cancelled`, `publish`,
 * `publish:receipt`, `message` (on subscription handles), `subscription:error`,
 * `closed`.
 */
export class QueueInstance extends EventEmitter {
  /**
   * @param {import('./queue-manager.js').QueueManager} manager Owning manager.
   * @param {string} name Queue name (shared across generations).
   * @param {number} generation Per-name monotonic generation, starting at 1.
   * @param {object} [options]
   * @param {number} [options.graceMs] Grace window for this generation.
   */
  constructor(manager, name, generation, options = {}) {
    super();
    this.setMaxListeners(0);

    /** @type {import('./queue-manager.js').QueueManager} */
    this.manager = manager;
    /** Queue name. */
    this.name = name;
    /** Per-name generation number (1-based). */
    this.generation = generation;
    /** Stable instance identity, e.g. `jobs#2`. */
    this.id = `${name}#${generation}`;

    /** Grace window in milliseconds for this instance. */
    this.graceMs = validateNonNegativeFinite(
      options.graceMs === undefined ? manager.graceMs : options.graceMs,
      'graceMs',
    );

    /** @type {import('./scheduler.js').Scheduler} */
    this.scheduler = manager.scheduler;

    /** Current lifecycle state. */
    this.state = QueueState.OPEN;
    /** Current phase. */
    this.phase = QueuePhase.IDLE;
    /** @type {string|null} */
    this.closeReason = null;
    /** @type {number} */
    this.createdAt = this.scheduler.now();
    /** @type {number|null} */
    this.closedAt = null;

    /** FIFO unclaimed messages accepted by THIS generation. */
    this.backlog = [];
    /** Instance-local publish sequence (restarts at 1 for every generation). */
    this._messageSequence = 0;

    /** Active / recently ended subscriptions keyed by subscription id. */
    this._subscribers = new Map();
    /** Pending long-poll `get()` waiters in insertion (FIFO) order. */
    this._waiters = new Set();
    /** Waiter id counter. */
    this._waiterSequence = 0;

    /** Grace timer handle (opaque per scheduler). */
    this._graceHandle = null;
    /** @type {number|null} */
    this._graceStartedAt = null;
    /** @type {number|null} */
    this._graceDeadlineAt = null;

    /** Round-robin cursor for competing push delivery. */
    this._roundRobin = 0;

    /** Cached closure result handed to late `get()` calls. */
    this._closedResultValue = null;

    /** Basic counters. */
    this.stats = { published: 0, claimed: 0, pushed: 0 };
  }

  // -------------------------------------------------------------------------
  // Observability
  // -------------------------------------------------------------------------

  /**
   * Plain JSON-safe snapshot of the instance.
   * @returns {object}
   */
  snapshot() {
    return {
      id: this.id,
      name: this.name,
      generation: this.generation,
      state: this.state,
      phase: this.phase,
      closeReason: this.closeReason,
      createdAt: this.createdAt,
      closedAt: this.closedAt,
      graceMs: this.graceMs,
      graceStartedAt: this._graceStartedAt,
      graceDeadlineAt: this._graceDeadlineAt,
      subscriberCount: this._subscribers.size,
      subscriptionIds: [...this._subscribers.keys()],
      backlogLength: this.backlog.length,
      pendingWaiters: this._waiters.size,
      stats: { ...this.stats },
    };
  }

  /**
   * Return a defensive copy of the current backlog messages (FIFO order).
   * @returns {Array<object>}
   */
  peekBacklog() {
    return this.backlog.map((message) => ({ ...message, payload: message.payload }));
  }

  // -------------------------------------------------------------------------
  // Publishing
  // -------------------------------------------------------------------------

  /**
   * Accept a message into this generation's FIFO backlog.
   *
   * Acceptance is synchronous and authoritative: once `publish` returns the
   * receipt, the message belongs to THIS instance. A later same-name rebuild
   * gets its own empty backlog and never sees this message.
   *
   * The returned receipt always carries a `confirmation` promise:
   * - without a `receiptAdapter`, it resolves to the acceptance receipt;
   * - with a manager-level `receiptAdapter`, it resolves to the adapter's
   *   acknowledgement after the adapter confirms, and the corresponding
   *   `publish-receipt` callback is routed through the callback plane
   *   (so its delivery can be deferred across a rebuild).
   *
   * @param {*} [payload] Arbitrary payload (stored by reference).
   * @param {object} [options]
   * @returns {PublishReceipt}
   * @throws {QueueClosedError} if the instance has ended.
   */
  publish(payload, options = {}) {
    if (options === null || typeof options !== 'object') {
      throw new InvalidOptionError('options', options, 'an object');
    }
    if (this.state === QueueState.CLOSED) {
      throw new QueueClosedError({
        name: this.name,
        generation: this.generation,
        reason: this.closeReason,
        operation: 'publish',
      });
    }

    const now = this.scheduler.now();
    const seq = ++this._messageSequence;
    const message = {
      messageId: `${this.name}#${this.generation}:msg-${seq}`,
      seq,
      name: this.name,
      generation: this.generation,
      payload,
      publishedAt: now,
    };
    this.backlog.push(message);
    this.stats.published += 1;

    /** @type {PublishReceipt} */
    const receipt = {
      ok: true,
      name: this.name,
      generation: this.generation,
      messageId: message.messageId,
      seq,
      publishedAt: now,
      acceptedAt: now,
    };

    const adapter = this.manager._receiptAdapter;
    if (adapter) {
      // Invoke the adapter synchronously at acceptance so adapters can hand
      // back a controllable deferred; the confirmation itself settles later.
      let adapterOutcome;
      try {
        adapterOutcome = adapter.confirm(message, {
          name: this.name,
          generation: this.generation,
          messageId: message.messageId,
          seq,
        });
      } catch (error) {
        receipt.confirmation = Promise.reject(error);
      }
      if (receipt.confirmation === undefined) {
        receipt.confirmation = Promise.resolve(adapterOutcome)
          .then((ack) => this.manager._routeCallback(
            {
              kind: 'publish-receipt',
              name: this.name,
              generation: this.generation,
              detail: { messageId: message.messageId, seq },
            },
            () => {
              const event = { ...receipt, ack, deliveredAt: this.scheduler.now() };
              this.emit('publish:receipt', event);
              this.manager.emit('publish:receipt', event);
              return ack;
            },
          ))
          .then((routed) => routed.value);
      }
    } else {
      receipt.confirmation = Promise.resolve({
        ok: true,
        name: this.name,
        generation: this.generation,
        messageId: message.messageId,
        seq,
      });
    }

    this.emit('publish', { ...receipt, payload });
    this.manager.emit('publish', { ...receipt, payload });

    this._pump();
    return receipt;
  }

  // -------------------------------------------------------------------------
  // Subscriptions (presence that drives the grace timer)
  // -------------------------------------------------------------------------

  /**
   * Register a subscriber (a connected consumer) on this instance.
   *
   * Accepting a subscription while the instance is in `grace` is the
   * "successful reconnect / 接回" event: the pending reclaim timer is
   * cancelled and its reclamation is revoked. The preserved backlog remains
   * readable via {@link QueueInstance#get} (or via a `handler` / `message`
   * listener with push delivery).
   *
   * @param {object|string} [optionsOrId] Options object or subscription id.
   * @param {string} [optionsOrId.id] Caller-stable subscription id (generated
   *        when omitted). Reusing an id after `unsubscribe` is allowed; an
   *        active duplicate throws.
   * @param {(message: object, sub: Subscription) => void} [optionsOrId.handler]
   *        Optional push handler.
   * @param {number} [optionsOrId.createdAt] Override acceptance time.
   * @param {(message: object, sub: Subscription) => void} [maybeHandler]
   *        Convenience handler when the first argument is an id string.
   * @returns {Subscription}
   * @throws {QueueClosedError} if the instance has ended.
   * @throws {SubscriptionExistsError} if the id is active.
   */
  subscribe(optionsOrId = {}, maybeHandler = null) {
    /** @type {{id?:string, handler?:Function, createdAt?:number}} */
    let options;
    if (typeof optionsOrId === 'string') {
      options = { id: optionsOrId, handler: maybeHandler };
    } else if (optionsOrId === null || typeof optionsOrId !== 'object') {
      throw new InvalidOptionError('subscribe options', optionsOrId, 'an object or an id string');
    } else {
      options = { ...optionsOrId };
      if (typeof maybeHandler === 'function' && options.handler === undefined) {
        options.handler = maybeHandler;
      }
    }

    if (this.state === QueueState.CLOSED) {
      throw new QueueClosedError({
        name: this.name,
        generation: this.generation,
        reason: this.closeReason,
        operation: 'subscribe',
      });
    }

    const subscriptionId =
      typeof options.id === 'string' && options.id.trim().length > 0
        ? options.id
        : `sub_${++this.manager._subscriptionSequence}`;

    const existing = this._subscribers.get(subscriptionId);
    if (existing && existing.active) {
      throw new SubscriptionExistsError(subscriptionId, this.name, this.generation);
    }

    const createdAt = options.createdAt === undefined ? this.scheduler.now() : options.createdAt;
    const subscription = new Subscription(this, subscriptionId, { handler: options.handler, createdAt });
    this._subscribers.set(subscriptionId, subscription);

    if (this.phase === QueuePhase.GRACE) {
      // Successful 接回 within the grace window: revoke this reclaim.
      this._cancelGrace('reconnect');
    } else {
      this.phase = QueuePhase.SERVING;
    }

    this.emit('subscribe', subscription.snapshot());
    this.manager.emit('subscribe', subscription.snapshot());

    // A handler may immediately drain preserved backlog; a plain presence
    // subscription just becomes the new last subscriber.
    this._pump();
    return subscription;
  }

  /**
   * Remove a subscription. When this was the last active subscriber the
   * grace timer is armed (or restarted with a fresh full window).
   *
   * The state transition is synchronous; the returned promise resolves after
   * the unsubscribe acknowledgement callback has been delivered through the
   * manager's callback plane. Unknown / already-ended ids return a
   * `not-found` result without touching the timer.
   *
   * @param {string} subscriptionId
   * @returns {Promise<UnsubscribeResult>}
   */
  async unsubscribe(subscriptionId) {
    const now = this.scheduler.now();
    const subscription = this._subscribers.get(subscriptionId);

    if (!subscription || !subscription.active) {
      /** @type {UnsubscribeResult} */
      const notFound = {
        ok: false,
        outcome: 'not-found',
        name: this.name,
        generation: this.generation,
        subscriptionId,
        at: now,
      };
      return notFound;
    }

    // --- Synchronous state transition (the module accepts the leave now) ---
    subscription.active = false;
    this._subscribers.delete(subscriptionId);
    subscription.emit('unsubscribe', { ...subscription.snapshot(), at: now });
    this.emit('unsubscribe', { ...subscription.snapshot(), at: now, remaining: this._subscribers.size });
    this.manager.emit('unsubscribe', {
      ...subscription.snapshot(),
      at: now,
      remaining: this._subscribers.size,
    });

    let graceArmed = false;
    let graceDeadlineAt = null;
    if (this.state === QueueState.OPEN && this._subscribers.size === 0) {
      this._armGrace();
      graceArmed = true;
      graceDeadlineAt = this._graceDeadlineAt;
    }

    /** @type {UnsubscribeResult} */
    const result = {
      ok: true,
      outcome: 'unsubscribed',
      name: this.name,
      generation: this.generation,
      subscriptionId,
      unsubscribedAt: now,
      graceArmed,
      graceMs: this.graceMs,
      graceDeadlineAt,
    };

    // --- Deferred acknowledgement callback (generation-scoped) ---
    await this.manager._routeCallback(
      {
        kind: 'unsubscribe',
        name: this.name,
        generation: this.generation,
        detail: { subscriptionId, unsubscribedAt: now, graceArmed },
      },
      () => {
        const ack = { ...result, deliveredAt: this.scheduler.now() };
        this.emit('unsubscribe:ack', ack);
        this.manager.emit('unsubscribe:ack', ack);
        return ack;
      },
    );

    return result;
  }

  // -------------------------------------------------------------------------
  // Pull claims (long-poll)
  // -------------------------------------------------------------------------

  /**
   * Claim the oldest backlog message (FIFO).
   *
   * If the backlog is empty the call waits (long-poll) until a message is
   * published, `timeoutMs` elapses, the optional `signal` aborts, or the
   * instance ends. The resolved value is a discriminated result:
   *
   * - `{ outcome: 'message', message }` — a claimed message;
   * - `{ outcome: 'closed', reason, ... }` — the instance ended while waiting
   *   (every pending waiter receives this closure result);
   * - `{ outcome: 'timeout' }` — the wait deadline elapsed;
   * - `{ outcome: 'aborted' }` — the AbortSignal fired.
   *
   * `get()` never rejects for queue closure; closure is a result.
   *
   * @param {object} [options]
   * @param {number} [options.timeoutMs] Max wait; omitted = wait indefinitely.
   * @param {AbortSignal} [options.signal] Optional abort signal.
   * @returns {Promise<GetResult>}
   */
  get(options = {}) {
    if (options === null || typeof options !== 'object') {
      throw new InvalidOptionError('options', options, 'an object');
    }
    const timeoutMs = options.timeoutMs === undefined || options.timeoutMs === null
      ? null
      : validatePositiveFinite(options.timeoutMs, 'timeoutMs');
    const signal = options.signal ?? null;
    if (signal !== null && (typeof signal !== 'object' || typeof signal.addEventListener !== 'function')) {
      throw new InvalidOptionError('signal', signal, 'an AbortSignal');
    }

    if (this.state === QueueState.CLOSED) {
      return Promise.resolve(this._closedResultValue ?? this._closedResult(this.closeReason));
    }

    if (this.backlog.length > 0) {
      const message = this.backlog.shift();
      this.stats.claimed += 1;
      return Promise.resolve(this._messageResult(message));
    }

    return new Promise((resolve) => {
      /** @type {Waiter} */
      const waiter = {
        id: ++this._waiterSequence,
        settled: false,
        timeoutHandle: null,
        onAbort: null,
        settle: null,
      };

      const finish = (result) => {
        if (waiter.settled) return;
        waiter.settled = true;
        this._waiters.delete(waiter);
        if (waiter.timeoutHandle !== null) {
          this.scheduler.clearTimeout(waiter.timeoutHandle);
          waiter.timeoutHandle = null;
        }
        if (waiter.onAbort && signal) {
          signal.removeEventListener('abort', waiter.onAbort);
          waiter.onAbort = null;
        }
        resolve(result);
      };
      waiter.settle = finish;
      this._waiters.add(waiter);

      if (timeoutMs !== null) {
        waiter.timeoutHandle = this.scheduler.setTimeout(
          () => finish(this._timeoutResult(timeoutMs)),
          timeoutMs,
        );
      }

      if (signal) {
        if (signal.aborted) {
          finish(this._abortedResult());
        } else {
          waiter.onAbort = () => finish(this._abortedResult());
          signal.addEventListener('abort', waiter.onAbort, { once: true });
        }
      }
    });
  }

  // -------------------------------------------------------------------------
  // Explicit close
  // -------------------------------------------------------------------------

  /**
   * End this instance immediately with reason `manual`.
   *
   * Idempotent: closing an already-closed instance returns its cached closure
   * result and does not re-run teardown.
   * @returns {ClosedResult}
   */
  close() {
    return this._close(CloseReason.MANUAL);
  }

  // -------------------------------------------------------------------------
  // Internal: grace timer
  // -------------------------------------------------------------------------

  /** @private Arm a fresh full grace window (called on last-subscriber leave). */
  _armGrace() {
    if (this.state !== QueueState.OPEN) return;
    if (this._graceHandle !== null) {
      this.scheduler.clearTimeout(this._graceHandle);
      this._graceHandle = null;
    }
    const now = this.scheduler.now();
    this.phase = QueuePhase.GRACE;
    this._graceStartedAt = now;
    this._graceDeadlineAt = now + this.graceMs;
    this._graceHandle = this.scheduler.setTimeout(() => this._onGraceExpired(), this.graceMs);
    this.emit('grace:armed', this._graceSnapshot());
  }

  /** @private Cancel the running grace window because a subscriber reconnected. */
  _cancelGrace(reason) {
    const hadHandle = this._graceHandle !== null;
    const deadlineAt = this._graceDeadlineAt;
    const startedAt = this._graceStartedAt;
    if (hadHandle) {
      this.scheduler.clearTimeout(this._graceHandle);
      this._graceHandle = null;
    }
    const wasGrace = this.phase === QueuePhase.GRACE;
    if (wasGrace) {
      this.phase = QueuePhase.SERVING;
      this.emit('grace:cancelled', {
        name: this.name,
        generation: this.generation,
        reason,
        cancelledAt: this.scheduler.now(),
        startedAt,
        deadlineAt,
        graceMs: this.graceMs,
        revokedReclaim: true,
      });
    }
    this._graceStartedAt = null;
    this._graceDeadlineAt = null;
    return wasGrace;
  }

  /** @private Grace deadline callback. */
  _onGraceExpired() {
    this._graceHandle = null;
    if (this.state !== QueueState.OPEN) return;
    // A reconnect must have cancelled the timer; this is a defensive guard.
    if (this._subscribers.size > 0) return;
    this._close(CloseReason.GRACE_EXPIRED);
  }

  /** @private Snapshot payload for grace events. */
  _graceSnapshot() {
    return {
      name: this.name,
      generation: this.generation,
      graceMs: this.graceMs,
      startedAt: this._graceStartedAt,
      deadlineAt: this._graceDeadlineAt,
      subscriberCount: this._subscribers.size,
    };
  }

  // -------------------------------------------------------------------------
  // Internal: close / pump / result builders
  // -------------------------------------------------------------------------

  /**
   * Terminate the instance. Runs the teardown exactly once.
   * @param {string} reason One of {@link CloseReason}.
   * @returns {ClosedResult}
   * @private
   */
  _close(reason) {
    if (this.state === QueueState.CLOSED) {
      return this._closedResultValue;
    }

    this.state = QueueState.CLOSED;
    this.phase = QueuePhase.CLOSED;
    this.closeReason = reason;
    this.closedAt = this.scheduler.now();

    if (this._graceHandle !== null) {
      this.scheduler.clearTimeout(this._graceHandle);
      this._graceHandle = null;
    }
    this._graceStartedAt = null;
    this._graceDeadlineAt = null;

    const closure = this._closedResult(reason);
    this._closedResultValue = closure;

    // 1) Settle all waiting pulls with the closure result. This happens before
    //    the reclaim callback is posted so a promise-driven rebuild is accepted
    //    before terminal callbacks are delivered.
    const waiters = [...this._waiters];
    this._waiters.clear();
    for (const waiter of waiters) {
      waiter.settle(closure);
    }

    // 2) End subscription presence relationships.
    for (const subscription of this._subscribers.values()) {
      subscription.active = false;
      subscription.emit('closed', closure);
    }

    // 3) Instance-level closed notification (synchronous state fact).
    this.emit('closed', closure);

    // 4) Manager bookkeeping + generation-scoped reclaim callback plane.
    this.manager._onInstanceClosed(this, reason, closure);

    return closure;
  }

  /**
   * Move accepted messages to waiters and push consumers.
   *
   * Long-poll waiters are served first (explicit pending claims), then push
   * subscribers with `message` listeners compete FIFO/round-robin for the
   * remaining backlog.
   * @private
   */
  _pump() {
    while (this.backlog.length > 0 && this._waiters.size > 0) {
      const waiter = this._waiters.values().next().value;
      const message = this.backlog.shift();
      this.stats.claimed += 1;
      waiter.settle(this._messageResult(message));
    }

    let safety = 0;
    while (this.backlog.length > 0) {
      safety += 1;
      if (safety > 1_000_000) break; // defensive; unreachable in normal use
      const consumers = [...this._subscribers.values()].filter(
        (sub) => sub.active && sub.listenerCount('message') > 0,
      );
      if (consumers.length === 0) break;

      const sub = consumers[this._roundRobin % consumers.length];
      this._roundRobin += 1;
      const message = this.backlog.shift();
      this.stats.pushed += 1;
      sub.delivered += 1;
      try {
        sub.emit('message', message);
      } catch (error) {
        // A consumer listener failed: make the message available again and
        // surface the failure instead of losing it silently.
        this.emit('subscription:error', {
          name: this.name,
          generation: this.generation,
          subscriptionId: sub.id,
          messageId: message.messageId,
          error,
        });
        this.manager.emit('subscription:error', {
          name: this.name,
          generation: this.generation,
          subscriptionId: sub.id,
          messageId: message.messageId,
          error,
        });
        this.backlog.unshift(message);
        break;
      }
    }
  }

  /**
   * Report a handler error coming from the Subscription's wrapped handler.
   * @param {Subscription} subscription
   * @param {object} message
   * @param {unknown} error
   * @private
   */
  _reportHandlerError(subscription, message, error) {
    this.emit('subscription:error', {
      name: this.name,
      generation: this.generation,
      subscriptionId: subscription.id,
      messageId: message?.messageId ?? null,
      error,
    });
    this.manager.emit('subscription:error', {
      name: this.name,
      generation: this.generation,
      subscriptionId: subscription.id,
      messageId: message?.messageId ?? null,
      error,
    });
  }

  /** @private */
  _messageResult(message) {
    return {
      ok: true,
      outcome: GetOutcome.MESSAGE,
      name: this.name,
      generation: this.generation,
      message,
      claimedAt: this.scheduler.now(),
    };
  }

  /** @private */
  _closedResult(reason) {
    return {
      ok: false,
      outcome: GetOutcome.CLOSED,
      name: this.name,
      generation: this.generation,
      reason,
      closedAt: this.closedAt ?? this.scheduler.now(),
    };
  }

  /** @private */
  _timeoutResult(timeoutMs) {
    return {
      ok: false,
      outcome: GetOutcome.TIMEOUT,
      name: this.name,
      generation: this.generation,
      timeoutMs,
      at: this.scheduler.now(),
    };
  }

  /** @private */
  _abortedResult() {
    return {
      ok: false,
      outcome: GetOutcome.ABORTED,
      name: this.name,
      generation: this.generation,
      at: this.scheduler.now(),
    };
  }
}

/**
 * @typedef {object} PublishReceipt
 * @property {true} ok
 * @property {string} name
 * @property {number} generation
 * @property {string} messageId
 * @property {number} seq
 * @property {number} publishedAt
 * @property {number} acceptedAt
 * @property {Promise<*>} confirmation Resolves to the broker/adapter ack.
 */

/**
 * @typedef {object} UnsubscribeResult
 * @property {boolean} ok
 * @property {string} outcome `unsubscribed` | `not-found`
 * @property {string} name
 * @property {number} generation
 * @property {string} subscriptionId
 * @property {number} [unsubscribedAt]
 * @property {boolean} [graceArmed]
 * @property {number} [graceMs]
 * @property {number|null} [graceDeadlineAt]
 * @property {number} [at]
 */

/**
 * @typedef {object} GetResult
 * @property {boolean} ok
 * @property {'message'|'closed'|'timeout'|'aborted'} outcome
 * @property {string} name
 * @property {number} generation
 */

/**
 * @typedef {object} ClosedResult GetResult & { outcome:'closed', reason:string, closedAt:number }
 */

/**
 * @typedef {object} Waiter
 * @property {number} id
 * @property {boolean} settled
 * @property {object|null} timeoutHandle
 * @property {(() => void)|null} onAbort
 * @property {(result: GetResult) => void|null} settle
 */
