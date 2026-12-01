import { EventEmitter } from 'node:events';
import {
  BrokerError,
  ClaimNotFoundError,
  ClearRequestConflictError,
  ClearRequestNotFoundError,
  InvalidOptionError,
  InvalidTopicError,
  SubscriptionExistsError,
  SubscriptionNotFoundError,
} from './errors.js';

/** Entry lifecycle states for one subscription's copy of a message. */
export const EntryState = Object.freeze({
  PENDING: 'pending', // waiting in the subscription queue, claimable
  CLAIMED: 'claimed', // handed to a consumer under a lease
  ACKED: 'acked', // consumer confirmed the message
  CLEARED: 'cleared', // settled by a cutoff-scoped clear request
});

/** Clear-operation lifecycle states. */
export const ClearStatus = Object.freeze({
  ACTIVE: 'active',
  COMPLETED: 'completed',
});

const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_BATCH_SIZE = 100;
const DRAIN_STEP_LIMIT = 1_000_000;

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function positiveInteger(value, optionName) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new InvalidOptionError(optionName, value, 'expected a positive integer');
  }
  return value;
}

function positiveNumber(value, optionName) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new InvalidOptionError(optionName, value, 'expected a positive finite number');
  }
  return value;
}

/**
 * In-memory message broker with per-topic publish sequence numbers and
 * cutoff-scoped backlog clearing for individual subscriptions.
 *
 * @example
 * import { MessageBroker, ManualClock } from './src/index.js';
 *
 * const clock = new ManualClock();
 * const broker = new MessageBroker({ now: clock.now });
 * const sub = broker.subscribe('orders');
 * broker.publish('orders', { id: 1 });
 * const clear = broker.clearBacklog(sub.subscriptionId, { requestId: 'clear-1' });
 * // clear.cutoff is the publish sequence captured at acceptance time.
 */
export class MessageBroker extends EventEmitter {
  /**
   * @param {object} [options]
   * @param {() => number} [options.now] Clock returning epoch milliseconds.
   *        Defaults to `Date.now`. Pass `ManualClock#now` for deterministic tests.
   * @param {number} [options.defaultLeaseMs=30000] Default claim lease duration.
   * @param {number} [options.defaultBatchSize=100] Default maximum entries swept
   *        by one clear step.
   */
  constructor(options = {}) {
    super();
    if (options.now !== undefined && typeof options.now !== 'function') {
      throw new InvalidOptionError('now', options.now, 'expected a function returning epoch milliseconds');
    }
    this._now = options.now ?? (() => Date.now());
    this._defaultLeaseMs =
      options.defaultLeaseMs === undefined
        ? DEFAULT_LEASE_MS
        : positiveNumber(options.defaultLeaseMs, 'defaultLeaseMs');
    this._defaultBatchSize =
      options.defaultBatchSize === undefined
        ? DEFAULT_BATCH_SIZE
        : positiveInteger(options.defaultBatchSize, 'defaultBatchSize');

    /** @type {Map<string, {name:string, nextSeq:number, messages:Map<number,object>}>} */
    this._topics = new Map();
    /** @type {Map<string, SubscriptionState>} */
    this._subscriptions = new Map();
    /** @type {Map<string, ClaimRecord>} global claim-token index */
    this._claims = new Map();
    /** @type {Map<string, ClearOperation>} idempotent clear-request index */
    this._clearRequests = new Map();
    /** Monotonic counter for generated ids. */
    this._idSequence = 0;
  }

  // -------------------------------------------------------------------------
  // Public: publishing and subscriptions
  // -------------------------------------------------------------------------

  /**
   * Publish a message to a topic. Every publish gets a topic-local monotonic
   * sequence number (`seq`, starting at 1) which is the ordering coordinate
   * used by clear cutoffs. The message is fanned out to every subscription
   * that already exists on the topic.
   *
   * @param {string} topic Topic name.
   * @param {*} [payload] Arbitrary JSON-ish payload (stored by reference).
   * @param {object} [options]
   * @param {number} [options.publishedAt] Override the published timestamp.
   * @returns {{messageId:string, topic:string, seq:number, payload:*, publishedAt:number}}
   */
  publish(topic, payload, options = {}) {
    if (!isNonEmptyString(topic)) throw new InvalidTopicError(topic);
    const topicState = this._getOrCreateTopic(topic);
    const seq = ++topicState.nextSeq;
    const messageId = `msg_${++this._idSequence}`;
    const publishedAt = options.publishedAt ?? this._now();
    const message = { messageId, topic, seq, payload, publishedAt };
    topicState.messages.set(seq, message);

    for (const subscription of this._subscriptions.values()) {
      if (subscription.topic === topic) {
        this._enqueueMessage(subscription, message);
      }
    }

    this.emit('publish', { ...message });
    return { messageId, topic, seq, payload, publishedAt };
  }

  /**
   * Create a subscription on a topic. Subscriptions only receive messages
   * published after they are created; each subscription keeps its own
   * independent queue state, so clearing one never affects another.
   *
   * @param {string} topic Topic name (created on demand).
   * @param {object} [options]
   * @param {string} [options.subscriptionId] Stable caller-chosen id. Generated
   *        when omitted.
   * @returns {{subscriptionId:string, topic:string, createdAt:number}}
   */
  subscribe(topic, options = {}) {
    if (!isNonEmptyString(topic)) throw new InvalidTopicError(topic);
    const subscriptionId = options.subscriptionId ?? `sub_${++this._idSequence}`;
    if (this._subscriptions.has(subscriptionId)) {
      throw new SubscriptionExistsError(subscriptionId);
    }
    this._getOrCreateTopic(topic);
    const createdAt = this._now();
    /** @type {SubscriptionState} */
    const subscription = {
      subscriptionId,
      topic,
      createdAt,
      /** @type {Map<string, Entry>} */
      entries: new Map(),
      /** Entry ids of `state === 'pending'`, sorted by message seq ascending. */
      pendingIds: [],
      /** @type {Map<string, ClaimRecord>} */
      claims: new Map(),
    };
    this._subscriptions.set(subscriptionId, subscription);
    this.emit('subscribe', { subscriptionId, topic, createdAt });
    return { subscriptionId, topic, createdAt };
  }

  /**
   * List known topics with their publish sequence counter.
   * @returns {Array<{topic:string, nextSeq:number, messageCount:number}>}
   */
  listTopics() {
    return [...this._topics.values()].map((t) => ({
      topic: t.name,
      nextSeq: t.nextSeq,
      messageCount: t.messages.size,
    }));
  }

  /**
   * List subscriptions (summary only).
   * @returns {Array<{subscriptionId:string, topic:string, createdAt:number}>}
   */
  listSubscriptions() {
    return [...this._subscriptions.values()].map((s) => ({
      subscriptionId: s.subscriptionId,
      topic: s.topic,
      createdAt: s.createdAt,
    }));
  }

  /**
   * Inspect a subscription's queue state. This is a read-only snapshot useful
   * for observability and tests.
   * @param {string} subscriptionId
   * @returns {SubscriptionSnapshot}
   */
  getSubscription(subscriptionId) {
    const sub = this._requireSubscription(subscriptionId);
    const counts = { pending: 0, claimed: 0, acked: 0, cleared: 0 };
    const pendingSeqs = [];
    for (const entry of sub.entries.values()) {
      counts[entry.state] += 1;
      if (entry.state === EntryState.PENDING) pendingSeqs.push(entry.seq);
    }
    pendingSeqs.sort((a, b) => a - b);
    const activeClaims = [...sub.claims.values()].map((claim) => ({
      claimId: claim.claimId,
      seq: claim.seq,
      messageId: claim.entry?.messageId ?? null,
      claimedAt: claim.claimedAt,
      leaseMs: claim.leaseMs,
      leaseExpiresAt: claim.leaseExpiresAt,
    }));
    return {
      subscriptionId: sub.subscriptionId,
      topic: sub.topic,
      createdAt: sub.createdAt,
      counts,
      pendingSeqs,
      activeClaims,
    };
  }

  // -------------------------------------------------------------------------
  // Public: claim / acknowledge / reject / lease expiry
  // -------------------------------------------------------------------------

  /**
   * Claim the oldest pending message for a subscription (FIFO by publish seq).
   * Expired leases are reaped lazily first, so an expired in-scope claim is
   * settled by its clear request before a new message is handed out.
   *
   * @param {string} subscriptionId
   * @param {object} [options]
   * @param {number} [options.leaseMs] Lease duration in milliseconds; defaults
   *        to the broker's `defaultLeaseMs`.
   * @param {string} [options.claimId] Caller-chosen claim token (generated if omitted).
   * @returns {ClaimSnapshot | null} The claim, or `null` when nothing is pending.
   */
  claim(subscriptionId, options = {}) {
    const sub = this._requireSubscription(subscriptionId);

    // Validate every option BEFORE touching queue state so a bad call can
    // never dequeue an entry or consume a claim token.
    const now = this._now();
    const leaseMs =
      options.leaseMs === undefined ? this._defaultLeaseMs : positiveNumber(options.leaseMs, 'leaseMs');
    const claimId = options.claimId ?? `claim_${++this._idSequence}`;
    if (this._claims.has(claimId)) {
      throw new BrokerError(`Claim id already in use: ${claimId}`, 'CLAIM_ID_CONFLICT');
    }

    this._reapExpiredSubscription(sub, now);

    const entryId = sub.pendingIds.shift();
    if (entryId === undefined) return null;
    const entry = sub.entries.get(entryId);

    /** @type {ClaimRecord} */
    const claim = {
      claimId,
      entryId,
      subscriptionId: sub.subscriptionId,
      seq: entry.seq,
      claimedAt: now,
      leaseMs,
      leaseExpiresAt: now + leaseMs,
      status: 'active',
      entry,
    };
    entry.state = EntryState.CLAIMED;
    entry.claimId = claimId;
    entry.updatedAt = now;
    sub.claims.set(claimId, claim);
    this._claims.set(claimId, claim);

    const snapshot = this._claimSnapshot(claim, entry);
    this.emit('claim', snapshot);
    return snapshot;
  }

  /**
   * Acknowledge a claimed message. A claim held within its lease is always
   * confirmed normally — even while a clear request covering its sequence is
   * in progress. If the lease has already expired, the claim is settled via
   * the expiry path instead and `ok` is `false`.
   *
   * @param {string} claimId
   * @returns {AckResult}
   */
  ack(claimId) {
    const claim = this._requireClaim(claimId);
    const sub = this._requireSubscription(claim.subscriptionId);
    const now = this._now();

    if (now >= claim.leaseExpiresAt) {
      const settled = this._settleExpiredClaim(claim, now);
      const result = {
        ok: false,
        outcome: settled.outcome,
        reason: 'lease_expired',
        claimId,
        subscriptionId: sub.subscriptionId,
        topic: sub.topic,
        seq: claim.seq,
        settledAt: now,
        ...(settled.requestId ? { requestId: settled.requestId } : {}),
      };
      this.emit('ack', result);
      return result;
    }

    claim.status = 'settled';
    sub.claims.delete(claimId);
    this._claims.delete(claimId);

    const entry = sub.entries.get(claim.entryId);
    entry.state = EntryState.ACKED;
    entry.claimId = null;
    entry.updatedAt = now;

    const covering = this._coveringClearRequests(sub.subscriptionId, entry.seq);
    let receipt = null;
    for (const op of covering) {
      op.progress.ackedClaimed += 1;
      receipt = this._refreshClear(op);
    }

    const result = {
      ok: true,
      outcome: 'acked',
      reason: 'ack',
      claimId,
      subscriptionId: sub.subscriptionId,
      topic: sub.topic,
      messageId: entry.messageId,
      seq: entry.seq,
      ackedAt: now,
      ...(covering.length > 0
        ? { requestId: covering[0].requestId, cutoff: covering[0].cutoff, clearStatus: receipt?.status ?? null }
        : {}),
    };
    this.emit('ack', result);
    return result;
  }

  /**
   * Report that a claimed message failed processing.
   *
   * - If the message sequence falls inside a clear request's cutoff for this
   *   subscription, the message is settled as `cleared` (it is never requeued).
   * - Otherwise it is returned to the pending queue for redelivery.
   *
   * A call arriving after the lease deadline is handled through the expiry path.
   *
   * @param {string} claimId
   * @param {object} [options]
   * @returns {NackResult}
   */
  nack(claimId, options = {}) {
    const claim = this._requireClaim(claimId);
    const sub = this._requireSubscription(claim.subscriptionId);
    const now = options.now ?? this._now();

    if (now >= claim.leaseExpiresAt) {
      const settled = this._settleExpiredClaim(claim, now);
      const result = {
        ok: false,
        outcome: settled.outcome,
        reason: 'lease_expired',
        claimId,
        subscriptionId: sub.subscriptionId,
        topic: sub.topic,
        seq: claim.seq,
        settledAt: now,
        ...(settled.requestId ? { requestId: settled.requestId } : {}),
      };
      this.emit('nack', result);
      return result;
    }

    claim.status = 'settled';
    sub.claims.delete(claimId);
    this._claims.delete(claimId);

    const entry = sub.entries.get(claim.entryId);
    entry.updatedAt = now;

    const covering = this._coveringClearRequests(sub.subscriptionId, entry.seq);
    if (covering.length > 0) {
      const requestIds = [];
      let receipt = null;
      for (const op of covering) {
        requestIds.push(op.requestId);
        this._settleEntryCleared(entry, op, 'failed', now);
        receipt = this._refreshClear(op);
      }
      const result = {
        ok: true,
        outcome: 'cleared',
        reason: 'claim_failed',
        claimId,
        subscriptionId: sub.subscriptionId,
        topic: sub.topic,
        messageId: entry.messageId,
        seq: entry.seq,
        settledAt: now,
        requestId: requestIds[0],
        requestIds,
        cutoff: covering[0].cutoff,
        clearStatus: receipt?.status ?? null,
      };
      this.emit('nack', result);
      return result;
    }

    entry.state = EntryState.PENDING;
    entry.claimId = null;
    this._insertPending(sub, entry.entryId);

    const result = {
      ok: true,
      outcome: 'requeued',
      reason: 'claim_failed',
      claimId,
      subscriptionId: sub.subscriptionId,
      topic: sub.topic,
      messageId: entry.messageId,
      seq: entry.seq,
      requeuedAt: now,
    };
    this.emit('nack', result);
    return result;
  }

  /**
   * Reap all expired leases across every subscription. Expired claims whose
   * sequence is covered by a clear request are settled as cleared; all other
   * expired claims are returned to their subscription's pending queue.
   *
   * @param {object} [options]
   * @param {number} [options.now] Explicit current time (defaults to the clock).
   * @returns {{reaped:number, requeued:number, cleared:number, now:number}}
   */
  reapExpired(options = {}) {
    const now = options.now ?? this._now();
    let reaped = 0;
    let requeued = 0;
    let cleared = 0;
    for (const sub of this._subscriptions.values()) {
      const result = this._reapExpiredSubscription(sub, now);
      reaped += result.reaped;
      requeued += result.requeued;
      cleared += result.cleared;
    }
    return { reaped, requeued, cleared, now };
  }

  // -------------------------------------------------------------------------
  // Public: cutoff-scoped backlog clearing
  // -------------------------------------------------------------------------

  /**
   * Submit (or replay) a backlog-clear request for ONE subscription.
   *
   * The clear scope is fixed at the publish sequence number of the topic at
   * the moment the broker accepts the request (`cutoff`). Only entries of
   * `subscriptionId` with `seq <= cutoff` are ever touched; messages published
   * afterwards remain claimable throughout and afterwards. Other subscriptions
   * are completely unaffected.
   *
   * On a new request the broker records the operation and performs its first
   * clearing step (up to `batchSize` pending entries). Re-submitting the same
   * `requestId` is idempotent: it returns the original operation — same
   * `cutoff`, same request identity and current result — without performing
   * another step. Drive further steps with {@link advanceClear}, or run all
   * pending steps with {@link drainClear}.
   *
   * @param {string} subscriptionId The only subscription whose backlog is cleared.
   * @param {object} [options]
   * @param {string} [options.requestId] Idempotency key. Generated when omitted;
   *        pass a stable key (e.g. a client request id) so retries replay.
   * @param {number} [options.batchSize=100] Max pending entries swept in the
   *        first step (and default for later steps).
   * @returns {ClearReceipt}
   */
  clearBacklog(subscriptionId, options = {}) {
    const sub = this._requireSubscription(subscriptionId);
    const requestId = options.requestId ?? `clr_${++this._idSequence}`;

    const existing = this._clearRequests.get(requestId);
    if (existing) {
      if (existing.subscriptionId !== subscriptionId) {
        throw new ClearRequestConflictError(requestId, existing.subscriptionId, subscriptionId);
      }
      // Idempotent replay: never re-cut the cutoff and never run another step.
      return this._snapshotClear(existing);
    }

    const batchSize = positiveInteger(options.batchSize ?? this._defaultBatchSize, 'batchSize');
    const topicState = this._topics.get(sub.topic);
    // The cutoff is the publish sequence accepted NOW, synchronously, before
    // any clearing work begins. Node is single-threaded and publish() is
    // synchronous, so no publish can sneak between this read and the snapshot.
    const cutoff = topicState ? topicState.nextSeq : 0;
    const now = this._now();

    /** @type {ClearOperation} */
    const op = {
      requestId,
      subscriptionId,
      topic: sub.topic,
      cutoff,
      batchSize,
      status: ClearStatus.ACTIVE,
      createdAt: now,
      completedAt: null,
      steps: 0,
      progress: {
        sweptPending: 0,
        ackedClaimed: 0,
        clearedOnFailure: 0,
        clearedOnExpiry: 0,
      },
    };
    this._clearRequests.set(requestId, op);
    this.emit('clear:created', this._snapshotClear(op));

    return this._advanceClear(op, batchSize);
  }

  /**
   * Advance an existing clear request by one batch.
   * @param {string} requestId
   * @param {object} [options]
   * @param {number} [options.batchSize] Override the batch size for this step.
   * @returns {ClearReceipt}
   */
  advanceClear(requestId, options = {}) {
    const op = this._requireClearRequest(requestId);
    const receipt = this._snapshotClear(op);
    if (receipt.status === ClearStatus.COMPLETED) return receipt;
    const batchSize = positiveInteger(options.batchSize ?? op.batchSize, 'batchSize');
    return this._advanceClear(op, batchSize);
  }

  /**
   * Repeatedly advance a clear request until no in-scope entry is pending.
   *
   * The operation may remain `active` afterwards if in-scope messages are still
   * held by consumers under live leases: those settle via ack/nack/expiry and
   * {@link getClearRequest} / {@link advanceClear} will report completion then.
   *
   * @param {string} requestId
   * @param {object} [options]
   * @param {number} [options.batchSize] Batch size for every step.
   * @returns {ClearReceipt} The receipt after the last step.
   */
  drainClear(requestId, options = {}) {
    const op = this._requireClearRequest(requestId);
    const batchSize = positiveInteger(options.batchSize ?? op.batchSize, 'batchSize');
    let receipt = this._refreshClear(op);
    let guard = 0;
    while (receipt.status === ClearStatus.ACTIVE && receipt.progress.scopedPending > 0) {
      receipt = this._advanceClear(op, batchSize);
      guard += 1;
      if (guard > DRAIN_STEP_LIMIT) {
        throw new BrokerError(
          `Clear request ${requestId} exceeded ${DRAIN_STEP_LIMIT} steps`,
          'CLEAR_DRAIN_LIMIT',
        );
      }
    }
    return receipt;
  }

  /**
   * Fetch the current receipt for a clear request without advancing it.
   * @param {string} requestId
   * @returns {ClearReceipt | null}
   */
  getClearRequest(requestId) {
    const op = this._clearRequests.get(requestId);
    return op ? this._snapshotClear(op) : null;
  }

  // -------------------------------------------------------------------------
  // Internal mechanics
  // -------------------------------------------------------------------------

  /** @private */
  _getOrCreateTopic(topic) {
    let topicState = this._topics.get(topic);
    if (!topicState) {
      topicState = { name: topic, nextSeq: 0, messages: new Map() };
      this._topics.set(topic, topicState);
    }
    return topicState;
  }

  /** @private */
  _requireSubscription(subscriptionId) {
    const sub = this._subscriptions.get(subscriptionId);
    if (!sub) throw new SubscriptionNotFoundError(subscriptionId);
    return sub;
  }

  /** @private */
  _requireClaim(claimId) {
    const claim = this._claims.get(claimId);
    if (!claim) throw new ClaimNotFoundError(claimId);
    return claim;
  }

  /** @private */
  _requireClearRequest(requestId) {
    const op = this._clearRequests.get(requestId);
    if (!op) throw new ClearRequestNotFoundError(requestId);
    return op;
  }

  /** @private */
  _enqueueMessage(subscription, message) {
    const entry = {
      entryId: `entry_${++this._idSequence}`,
      messageId: message.messageId,
      topic: message.topic,
      seq: message.seq,
      payload: message.payload,
      publishedAt: message.publishedAt,
      state: EntryState.PENDING,
      claimId: null,
      clearRequestIds: [],
      settleReason: null,
      createdAt: this._now(),
      updatedAt: this._now(),
    };
    subscription.entries.set(entry.entryId, entry);
    this._insertPending(subscription, entry.entryId);
  }

  /** Insert a pending entry id into `pendingIds`, keeping seq ascending. */
  /** @private */
  _insertPending(subscription, entryId) {
    const seq = subscription.entries.get(entryId).seq;
    const ids = subscription.pendingIds;
    let lo = 0;
    let hi = ids.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (subscription.entries.get(ids[mid]).seq <= seq) lo = mid + 1;
      else hi = mid;
    }
    ids.splice(lo, 0, entryId);
  }

  /** All active clear requests for one subscription whose cutoff covers `seq`. */
  /** @private */
  _coveringClearRequests(subscriptionId, seq) {
    /** @type {ClearOperation[]} */
    const matches = [];
    for (const op of this._clearRequests.values()) {
      if (op.subscriptionId !== subscriptionId) continue;
      if (seq <= op.cutoff) matches.push(op);
    }
    // Newest / largest cutoff first for stable primary attribution.
    matches.sort((a, b) => b.cutoff - a.cutoff || b.createdAt - a.createdAt);
    return matches;
  }

  /**
   * Mark an entry settled as `cleared` under every covering clear request.
   * @private
   */
  _settleEntryCleared(entry, op, reason, now) {
    entry.state = EntryState.CLEARED;
    entry.claimId = null;
    entry.settleReason = reason; // 'backlog_clear' | 'failed' | 'expired'
    entry.updatedAt = now;
    if (!entry.clearRequestIds.includes(op.requestId)) {
      entry.clearRequestIds.push(op.requestId);
    }
    if (reason === 'failed') op.progress.clearedOnFailure += 1;
    else if (reason === 'expired') op.progress.clearedOnExpiry += 1;
    else if (reason === 'backlog_clear') op.progress.sweptPending += 1;
  }

  /**
   * Run one clearing batch for an operation: reap expired leases, then sweep
   * up to `batchSize` still-pending in-scope entries in seq order.
   * @private
   */
  _advanceClear(op, batchSize) {
    op.steps += 1;
    const sub = this._requireSubscription(op.subscriptionId);
    const now = this._now();

    const expiry = this._reapExpiredSubscription(sub, now);

    let swept = 0;
    /** @type {string[]} */
    const kept = [];
    for (const entryId of sub.pendingIds) {
      const entry = sub.entries.get(entryId);
      if (entry.state !== EntryState.PENDING) {
        kept.push(entryId);
        continue;
      }
      if (entry.seq <= op.cutoff && swept < batchSize) {
        this._settleEntryCleared(entry, op, 'backlog_clear', now);
        swept += 1;
      } else {
        kept.push(entryId);
      }
    }
    sub.pendingIds = kept;

    const receipt = this._refreshClear(op);
    this.emit('clear:step', {
      requestId: op.requestId,
      subscriptionId: op.subscriptionId,
      swept,
      expiry,
      receipt,
    });
    return receipt;
  }

  /** Reap expired active claims for one subscription at time `now`. @private */
  _reapExpiredSubscription(sub, now) {
    const result = { reaped: 0, requeued: 0, cleared: 0 };
    // Copy: settlement mutates the claims map.
    for (const claim of [...sub.claims.values()]) {
      if (claim.status !== 'active') continue;
      if (now < claim.leaseExpiresAt) continue;
      const settled = this._settleExpiredClaim(claim, now);
      result.reaped += 1;
      if (settled.outcome === 'cleared') result.cleared += 1;
      else result.requeued += 1;
    }
    return result;
  }

  /**
   * Settle a claim whose lease has expired (or which was reported after expiry).
   * In-scope claims are directly cleared by their clear request; out-of-scope
   * claims are requeued for redelivery.
   * @private
   */
  _settleExpiredClaim(claim, now) {
    const sub = this._requireSubscription(claim.subscriptionId);
    claim.status = 'expired';
    sub.claims.delete(claim.claimId);
    this._claims.delete(claim.claimId);

    const entry = sub.entries.get(claim.entryId);
    const covering = this._coveringClearRequests(sub.subscriptionId, claim.seq);

    if (covering.length > 0) {
      const requestIds = [];
      let receipt = null;
      for (const op of covering) {
        requestIds.push(op.requestId);
        this._settleEntryCleared(entry, op, 'expired', now);
        receipt = this._refreshClear(op);
      }
      this.emit('expire', {
        claimId: claim.claimId,
        subscriptionId: sub.subscriptionId,
        topic: sub.topic,
        seq: claim.seq,
        outcome: 'cleared',
        requestId: requestIds[0],
        requestIds,
        clearStatus: receipt?.status ?? null,
      });
      return { outcome: 'cleared', requestId: requestIds[0], requestIds };
    }

    entry.state = EntryState.PENDING;
    entry.claimId = null;
    entry.updatedAt = now;
    this._insertPending(sub, entry.entryId);
    this.emit('expire', {
      claimId: claim.claimId,
      subscriptionId: sub.subscriptionId,
      topic: sub.topic,
      seq: claim.seq,
      outcome: 'requeued',
    });
    return { outcome: 'requeued' };
  }

  /** Build a claim snapshot. @private */
  _claimSnapshot(claim, entry) {
    return {
      claimId: claim.claimId,
      subscriptionId: claim.subscriptionId,
      topic: entry.topic,
      messageId: entry.messageId,
      seq: claim.seq,
      payload: entry.payload,
      claimedAt: claim.claimedAt,
      leaseMs: claim.leaseMs,
      leaseExpiresAt: claim.leaseExpiresAt,
    };
  }

  /**
   * Derive the current receipt for an operation, persist its terminal status,
   * and emit `clear:complete` on the active→completed transition.
   * @private
   */
  _refreshClear(op) {
    const wasCompleted = op.status === ClearStatus.COMPLETED;
    const receipt = this._snapshotClear(op);
    if (!wasCompleted && op.status === ClearStatus.COMPLETED) {
      this.emit('clear:complete', receipt);
    }
    return receipt;
  }

  /** Build a fresh, JSON-safe receipt snapshot for a clear operation. @private */
  _snapshotClear(op) {
    const sub = this._subscriptions.get(op.subscriptionId);
    const scope = { total: 0, pending: 0, claimed: 0, acked: 0, cleared: 0 };
    if (sub) {
      for (const entry of sub.entries.values()) {
        if (entry.seq > op.cutoff) continue;
        scope.total += 1;
        if (entry.state === EntryState.PENDING) scope.pending += 1;
        else if (entry.state === EntryState.CLAIMED) scope.claimed += 1;
        else if (entry.state === EntryState.ACKED) scope.acked += 1;
        else if (entry.state === EntryState.CLEARED) scope.cleared += 1;
      }
    }
    const remaining = scope.pending + scope.claimed;
    const derivedStatus = remaining === 0 ? ClearStatus.COMPLETED : ClearStatus.ACTIVE;
    if (derivedStatus === ClearStatus.COMPLETED && op.status !== ClearStatus.COMPLETED) {
      op.status = ClearStatus.COMPLETED;
      op.completedAt = this._now();
    }

    const p = op.progress;
    return {
      requestId: op.requestId,
      subscriptionId: op.subscriptionId,
      topic: op.topic,
      cutoff: op.cutoff,
      status: op.status,
      createdAt: op.createdAt,
      completedAt: op.completedAt,
      batchSize: op.batchSize,
      steps: op.steps,
      progress: {
        sweptPending: p.sweptPending,
        ackedClaimed: p.ackedClaimed,
        clearedOnFailure: p.clearedOnFailure,
        clearedOnExpiry: p.clearedOnExpiry,
        clearedTotal: p.sweptPending + p.clearedOnFailure + p.clearedOnExpiry,
        scopedTotal: scope.total,
        scopedPending: scope.pending,
        scopedClaimed: scope.claimed,
        scopedAcked: scope.acked,
        scopedCleared: scope.cleared,
        remaining,
      },
    };
  }
}

/**
 * Functional factory for callers who prefer `createBroker()`.
 * @param {object} [options] Same options as {@link MessageBroker} constructor.
 * @returns {MessageBroker}
 */
export function createBroker(options) {
  return new MessageBroker(options);
}

export default MessageBroker;
