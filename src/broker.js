/**
 * BatchBroker — a small durable message broker with batch semantics.
 *
 * Model
 * -----
 * - A *published batch* has a monotonic `seq` (publish order) and contains
 *   items addressed by their zero-based `position` inside the batch. The
 *   `(batch.seq, item.position)` pair is the global original ordering and is
 *   preserved forever, including across redelivery.
 * - `claimBatch()` draws currently claimable items in original order, up to
 *   `maxItems`, and returns a *claim batch*. Every returned item carries its
 *   own opaque per-item `credential` (a lease token with an epoch).
 * - `ack(credential)` / `reject(credential)` act on exactly one item and only
 *   succeed while the token is the item's current, unexpired lease credential.
 * - When a lease deadline passes (`expiresAt <= now`), the item returns to the
 *   claimable pool. Its original `batchId`/`position` are untouched; the next
 *   claim issues a brand-new credential. A late ack carrying the old token is
 *   rejected.
 * - State is persisted through a {@link Store} adapter after every mutation, so
 *   a new Broker pointed at the same store recovers acknowledged positions and
 *   the pending delivery set. Expired leases are swept on construction and on
 *   every claim.
 */

import { randomBytes } from 'node:crypto';
import { BrokerError, ErrorCode } from './errors.js';
import { SystemClock } from './clock.js';
import { MemoryStore } from './store.js';

const STATE_FORMAT = 'pro213-batch-broker-state';
const STATE_VERSION = 1;

const DEFAULT_MAX_ITEMS = 10;
const DEFAULT_LEASE_MS = 30_000;

function randomSuffix() {
  return randomBytes(8).toString('hex');
}

function createInitialState() {
  return {
    format: STATE_FORMAT,
    version: STATE_VERSION,
    counters: { batch: 0, claim: 0, credential: 0 },
    /** batchId -> Batch */
    batches: {},
    /** credential token -> CredentialRecord */
    credentials: {},
  };
}

/** Accept persisted state from disk and fill anything missing. */
function normalizeState(loaded) {
  const initial = createInitialState();
  if (!loaded || typeof loaded !== 'object') return initial;
  const counters = { ...initial.counters, ...(loaded.counters && typeof loaded.counters === 'object' ? loaded.counters : {}) };
  return {
    format: STATE_FORMAT,
    version: STATE_VERSION,
    counters,
    batches: loaded.batches && typeof loaded.batches === 'object' ? loaded.batches : {},
    credentials: loaded.credentials && typeof loaded.credentials === 'object' ? loaded.credentials : {},
  };
}

function asNonNegativeInteger(value, name) {
  if (!Number.isInteger(value) || value < 0) {
    throw new BrokerError(
      `Invalid ${name}: expected a non-negative integer, got ${String(value)}`,
      ErrorCode.INVALID_ARGUMENT,
      { [name]: value },
    );
  }
  return value;
}

function asPositiveNumber(value, name) {
  if (!Number.isFinite(value) || value <= 0) {
    throw new BrokerError(
      `Invalid ${name}: expected a positive finite number, got ${String(value)}`,
      ErrorCode.INVALID_ARGUMENT,
      { [name]: value },
    );
  }
  return value;
}

/** Public, JSON-safe view of a batch item (never the live internal object). */
function itemView(batch, item) {
  return {
    batchId: batch.batchId,
    batchSeq: batch.seq,
    position: item.position,
    itemId: item.itemId,
    payload: item.payload,
    message: item.payload,
    status: item.status,
    attempt: item.attempts,
    createdAt: item.createdAt,
    ackedAt: item.ackedAt,
    timeoutCount: item.timeoutCount,
    rejectCount: item.rejectCount,
    lastRejectReason: item.lastRejectReason,
    lease: item.lease ? { ...item.lease } : null,
  };
}

export class Broker {
  /**
   * @param {object} [options]
   * @param {import('./clock.js').SystemClock|import('./clock.js').ManualClock} [options.clock]
   *        Time source (defaults to {@link SystemClock}). Inject a
   *        {@link ManualClock} for deterministic deadline tests.
   * @param {import('./store.js').MemoryStore|import('./store.js').JsonFileStore} [options.store]
   *        Persistence adapter (defaults to an in-memory store).
   * @param {number} [options.leaseMs=30000] Default claim lease duration in ms.
   * @param {() => string} [options.idSuffix] Override the random id suffix generator.
   */
  constructor(options = {}) {
    options ??= {};
    if (typeof options !== 'object') {
      throw new BrokerError('Broker options must be an object', ErrorCode.INVALID_ARGUMENT);
    }
    this.clock = options.clock ?? new SystemClock();
    if (typeof this.clock.now !== 'function') {
      throw new BrokerError('clock must implement now()', ErrorCode.INVALID_ARGUMENT);
    }
    this.store = options.store ?? new MemoryStore();
    if (typeof this.store.load !== 'function' || typeof this.store.save !== 'function') {
      throw new BrokerError('store must implement load() and save()', ErrorCode.INVALID_ARGUMENT);
    }
    this.defaultLeaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    asPositiveNumber(this.defaultLeaseMs, 'leaseMs');
    this._idSuffix = typeof options.idSuffix === 'function' ? options.idSuffix : randomSuffix;

    this.state = normalizeState(this.store.load());

    // Recovery: a process restart may have happened after lease deadlines.
    // Expire whatever is due before serving new claims.
    this.sweepExpired();
  }

  _persist() {
    this.store.save(this.state);
  }

  _nextBatchSeq() {
    this.state.counters.batch = asNonNegativeInteger(this.state.counters.batch ?? 0, 'counters.batch') + 1;
    return this.state.counters.batch;
  }

  _nextClaimId() {
    this.state.counters.claim += 1;
    return `claim_${this.state.counters.claim.toString(36)}_${this._idSuffix()}`;
  }

  _nextCredentialId() {
    this.state.counters.credential += 1;
    return `cred_${this.state.counters.credential.toString(36)}_${this._idSuffix()}`;
  }

  /** Batches sorted by original publish order. */
  _orderedBatches() {
    return Object.values(this.state.batches).sort((a, b) => a.seq - b.seq);
  }

  /**
   * Publish a batch of messages.
   *
   * @param {Array<*>} messages non-empty array of JSON-serializable payloads
   * @param {object} [options]
   * @param {string} [options.batchId] optional caller-chosen unique batch id
   * @param {*} [options.metadata] optional JSON-serializable batch metadata
   * @returns {{batchId:string, seq:number, publishedAt:number, count:number, items:Array<object>}}
   */
  publishBatch(messages, options = {}) {
    options ??= {};
    if (!Array.isArray(messages)) {
      throw new BrokerError('publishBatch(messages) expects an array of messages', ErrorCode.INVALID_ARGUMENT);
    }
    if (messages.length === 0) {
      throw new BrokerError('publishBatch requires at least one message', ErrorCode.INVALID_ARGUMENT);
    }
    if (typeof options !== 'object') {
      throw new BrokerError('publishBatch options must be an object', ErrorCode.INVALID_ARGUMENT);
    }

    const now = this.clock.now();

    let batchId = options.batchId ?? null;
    if (batchId !== null) {
      if (typeof batchId !== 'string' || batchId.trim().length === 0) {
        throw new BrokerError('options.batchId must be a non-empty string', ErrorCode.INVALID_ARGUMENT);
      }
      if (this.state.batches[batchId]) {
        throw new BrokerError(`Batch ${JSON.stringify(batchId)} already exists`, ErrorCode.INVALID_ARGUMENT, { batchId });
      }
    }

    // Validation passed — only now advance the monotonic sequence counter.
    const seq = this._nextBatchSeq();
    if (batchId === null) {
      batchId = `batch_${seq.toString(36)}_${this._idSuffix()}`;
    }

    const items = messages.map((payload, position) => ({
      itemId: `msg_${seq.toString(36)}_${position}_${this._idSuffix()}`,
      batchId,
      seq,
      position,
      payload,
      status: 'available', // available | leased | acked
      attempts: 0,
      createdAt: now,
      ackedAt: null,
      timeoutCount: 0,
      rejectCount: 0,
      lastRejectReason: null,
      lastRejectedAt: null,
      lease: null,
    }));

    const batch = {
      batchId,
      seq,
      publishedAt: now,
      metadata: options.metadata ?? null,
      items,
    };
    this.state.batches[batchId] = batch;
    this._persist();

    return {
      batchId,
      seq,
      publishedAt: now,
      count: items.length,
      items: items.map((item) => itemView(batch, item)),
    };
  }

  /**
   * Convenience for publishing a single message as a one-item batch.
   * Same return shape as {@link Broker#publishBatch}.
   */
  publish(message, options = {}) {
    return this.publishBatch([message], options);
  }

  /**
   * Claim a batch of currently deliverable items.
   *
   * Selection always follows original order: first by batch publish `seq`,
   * then by in-batch `position`. Expired leases are swept first, so timed-out
   * items re-enter the pool and are included.
   *
   * @param {object} [options]
   * @param {number} [options.maxItems=10] maximum items in this claim batch (0 = empty)
   * @param {string} [options.workerId='default-worker'] identifier of the claiming worker
   * @param {number} [options.leaseMs] lease duration for this claim (defaults to broker setting)
   * @param {string} [options.batchId] restrict to one published batch
   * @param {Array<number>} [options.positions] restrict to these in-batch positions
   * @param {Array<string>} [options.itemIds] restrict to these item ids
   * @returns {{claimId:string, workerId:string, claimedAt:number, leaseMs:number, expiresAt:number|null, count:number, items:Array<object>}}
   */
  claimBatch(options = {}) {
    options ??= {};
    if (typeof options !== 'object') {
      throw new BrokerError('claimBatch options must be an object', ErrorCode.INVALID_ARGUMENT);
    }
    const now = this.clock.now();
    this.sweepExpired(now);

    const maxItems = options.maxItems ?? DEFAULT_MAX_ITEMS;
    asNonNegativeInteger(maxItems, 'maxItems');

    const leaseMs = options.leaseMs ?? this.defaultLeaseMs;
    asPositiveNumber(leaseMs, 'leaseMs');

    const workerId = options.workerId ?? 'default-worker';
    if (typeof workerId !== 'string' || workerId.length === 0) {
      throw new BrokerError('workerId must be a non-empty string', ErrorCode.INVALID_ARGUMENT);
    }

    const batchIdFilter = options.batchId ?? null;
    if (batchIdFilter !== null && (typeof batchIdFilter !== 'string' || batchIdFilter.length === 0)) {
      throw new BrokerError('options.batchId must be a non-empty string', ErrorCode.INVALID_ARGUMENT);
    }

    let positionFilter = null;
    if (options.positions !== undefined && options.positions !== null) {
      if (!Array.isArray(options.positions) || options.positions.some((p) => !Number.isInteger(p) || p < 0)) {
        throw new BrokerError('options.positions must be an array of non-negative integers', ErrorCode.INVALID_ARGUMENT);
      }
      positionFilter = new Set(options.positions);
    }

    let itemIdFilter = null;
    if (options.itemIds !== undefined && options.itemIds !== null) {
      if (!Array.isArray(options.itemIds) || options.itemIds.some((id) => typeof id !== 'string')) {
        throw new BrokerError('options.itemIds must be an array of strings', ErrorCode.INVALID_ARGUMENT);
      }
      itemIdFilter = new Set(options.itemIds);
    }

    const candidates = [];
    for (const batch of this._orderedBatches()) {
      if (batchIdFilter && batch.batchId !== batchIdFilter) continue;
      for (const item of batch.items) {
        if (item.status !== 'available') continue;
        if (positionFilter && !positionFilter.has(item.position)) continue;
        if (itemIdFilter && !itemIdFilter.has(item.itemId)) continue;
        candidates.push({ batch, item });
      }
    }

    // Original ordering is the global tie-break for every reassembled batch.
    candidates.sort((a, b) => a.batch.seq - b.batch.seq || a.item.position - b.item.position);
    const chosen = candidates.slice(0, maxItems);

    const claimId = this._nextClaimId();
    const claimedItems = chosen.map(({ batch, item }) => {
      const credentialId = this._nextCredentialId();
      const epoch = item.attempts + 1;
      item.attempts += 1;
      const expiresAt = now + leaseMs;
      const lease = {
        credentialId,
        epoch,
        workerId,
        claimedAt: now,
        expiresAt,
        leaseMs,
      };
      item.status = 'leased';
      item.lease = lease;

      this.state.credentials[credentialId] = {
        credentialId,
        itemId: item.itemId,
        batchId: batch.batchId,
        position: item.position,
        epoch,
        workerId,
        claimedAt: now,
        expiresAt,
        state: 'active', // active | acked | rejected | expired
      };

      return {
        batchId: batch.batchId,
        batchSeq: batch.seq,
        position: item.position,
        itemId: item.itemId,
        payload: item.payload,
        message: item.payload,
        attempt: item.attempts,
        credential: credentialId,
        lease: { ...lease },
      };
    });

    const result = {
      claimId,
      workerId,
      claimedAt: now,
      leaseMs,
      expiresAt: claimedItems.length > 0 ? Math.min(...claimedItems.map((i) => i.lease.expiresAt)) : null,
      count: claimedItems.length,
      items: claimedItems,
    };
    this._persist();
    return result;
  }

  /** Alias for {@link Broker#claimBatch}. */
  claim(options = {}) {
    return this.claimBatch(options);
  }

  /**
   * Move every leased item whose deadline has been reached back to the
   * claimable pool. Expired credential records are marked `expired`, so late
   * acks carrying them are rejected.
   *
   * @param {number} [now] override the clock time (mainly for tests)
   * @returns {Array<{batchId:string, position:number, itemId:string, credential:string, expiredAt:number}>}
   */
  sweepExpired(now = this.clock.now()) {
    const expired = [];
    for (const batch of this._orderedBatches()) {
      for (const item of batch.items) {
        const lease = item.lease;
        if (item.status !== 'leased' || !lease) continue;
        if (lease.expiresAt > now) continue; // deadline not reached yet

        const record = this.state.credentials[lease.credentialId];
        if (record && record.state === 'active') record.state = 'expired';
        item.status = 'available';
        item.lease = null;
        item.timeoutCount += 1;
        expired.push({
          batchId: batch.batchId,
          position: item.position,
          itemId: item.itemId,
          credential: lease.credentialId,
          expiredAt: now,
        });
      }
    }
    if (expired.length > 0) this._persist();
    return expired;
  }

  /** Resolve a credential token to its record, batch and item. */
  _resolveCredential(credential) {
    if (typeof credential !== 'string' || credential.trim().length === 0) {
      throw new BrokerError(
        'credential must be the token string returned in claimBatch().items[].credential',
        ErrorCode.INVALID_ARGUMENT,
      );
    }
    const record = this.state.credentials[credential];
    if (!record) {
      throw new BrokerError(`Unknown credential token`, ErrorCode.UNKNOWN_CREDENTIAL, { credential });
    }
    const batch = this.state.batches[record.batchId];
    const item = batch ? batch.items[record.position] : undefined;
    if (!batch || !item || item.itemId !== record.itemId) {
      throw new BrokerError('Credential references an item that no longer exists', ErrorCode.UNKNOWN_CREDENTIAL, {
        credential,
        batchId: record.batchId,
        position: record.position,
      });
    }
    return { record, batch, item };
  }

  /**
   * Validate that a credential is still the item's current, unexpired lease.
   * On failure the item is expired on the spot if its deadline has passed.
   */
  _checkActiveCredential(credential) {
    const now = this.clock.now();
    const { record, item } = this._resolveCredential(credential);

    if (record.state === 'acked') {
      throw new BrokerError(
        `Credential for ${record.batchId}#${record.position} was already used to acknowledge the item`,
        ErrorCode.CREDENTIAL_ALREADY_ACKED,
        { batchId: record.batchId, position: record.position },
      );
    }
    if (record.state === 'rejected') {
      throw new BrokerError(
        `Credential for ${record.batchId}#${record.position} was already used to reject the item`,
        ErrorCode.CREDENTIAL_ALREADY_REJECTED,
        { batchId: record.batchId, position: record.position },
      );
    }

    // Deadline reached but sweep has not run yet: expire this lease now so the
    // item is immediately eligible for redelivery.
    if (record.state === 'active' && record.expiresAt <= now) {
      const lease = item.lease;
      if (item.status === 'leased' && lease && lease.credentialId === record.credentialId) {
        record.state = 'expired';
        item.status = 'available';
        item.lease = null;
        item.timeoutCount += 1;
        this._persist();
      }
      throw new BrokerError(
        `Claim deadline reached for ${record.batchId}#${record.position}; the credential is expired`,
        ErrorCode.LEASE_EXPIRED,
        { batchId: record.batchId, position: record.position, expiresAt: record.expiresAt, now },
      );
    }

    const isCurrentLease =
      record.state === 'active' &&
      item.status === 'leased' &&
      item.lease !== null &&
      item.lease.credentialId === record.credentialId;

    if (!isCurrentLease) {
      // The token is known but no longer the valid credential for the item
      // (deadline reached, or the item was re-claimed under a newer token).
      if (record.state === 'expired') {
        throw new BrokerError(
          `Credential for ${record.batchId}#${record.position} expired at ${record.expiresAt} and is no longer valid (the item may have been redelivered with a new credential)`,
          ErrorCode.LEASE_EXPIRED,
          { batchId: record.batchId, position: record.position, expiresAt: record.expiresAt, now },
        );
      }
      throw new BrokerError(
        `Credential for ${record.batchId}#${record.position} is no longer the current lease credential`,
        ErrorCode.CREDENTIAL_NOT_CURRENT,
        { batchId: record.batchId, position: record.position, recordState: record.state },
      );
    }

    return { now, record, item };
  }

  /**
   * Acknowledge a single item using its per-item credential.
   *
   * @param {string} credential token from a claim batch item
   * @param {object} [options]
   * @param {string} [options.note] optional note stored on the credential record
   * @returns {{ok:true, action:'ack', batchId:string, position:number, itemId:string, acknowledgedAt:number, attempt:number}}
   */
  ack(credential, options = {}) {
    options ??= {};
    const { now, record, item } = this._checkActiveCredential(credential);
    if (options.note !== undefined) {
      record.ackNote = options.note;
    }
    item.status = 'acked';
    item.ackedAt = now;
    item.lease = null;
    record.state = 'acked';
    record.ackedAt = now;
    this._persist();
    return {
      ok: true,
      action: 'ack',
      batchId: record.batchId,
      position: record.position,
      itemId: record.itemId,
      acknowledgedAt: now,
      attempt: item.attempts,
    };
  }

  /** Alias for {@link Broker#ack}. */
  acknowledge(credential, options = {}) {
    return this.ack(credential, options);
  }

  /**
   * Reject (negative-acknowledge) a single item.
   *
   * Releasing the lease puts the item back into the claimable pool immediately;
   * its original batch id and position are retained and the next claim issues
   * a new credential.
   *
   * @param {string} credential token from a claim batch item
   * @param {object} [options]
   * @param {string} [options.reason] optional rejection reason
   * @returns {{ok:true, action:'reject', batchId:string, position:number, itemId:string, requeued:true, rejectedAt:number, attempt:number}}
   */
  reject(credential, options = {}) {
    options ??= {};
    const { now, record, item } = this._checkActiveCredential(credential);
    const reason = options.reason !== undefined ? options.reason : null;

    item.status = 'available';
    item.lease = null;
    item.rejectCount += 1;
    item.lastRejectReason = reason;
    item.lastRejectedAt = now;

    record.state = 'rejected';
    record.rejectedAt = now;
    record.reason = reason ?? null;
    this._persist();

    return {
      ok: true,
      action: 'reject',
      batchId: record.batchId,
      position: record.position,
      itemId: record.itemId,
      requeued: true,
      rejectedAt: now,
      attempt: item.attempts,
    };
  }

  /** Alias for {@link Broker#reject}. */
  nack(credential, options = {}) {
    return this.reject(credential, options);
  }

  /** Return a deep snapshot of one batch (throws BATCH_NOT_FOUND). */
  getBatch(batchId) {
    const batch = this.state.batches[batchId];
    if (!batch) {
      throw new BrokerError(`Unknown batch: ${String(batchId)}`, ErrorCode.BATCH_NOT_FOUND, { batchId });
    }
    return structuredClone(batch);
  }

  /** Summary of all batches in original publish order. */
  listBatches() {
    return this._orderedBatches().map((batch) => ({
      batchId: batch.batchId,
      seq: batch.seq,
      publishedAt: batch.publishedAt,
      metadata: batch.metadata,
      count: batch.items.length,
      items: batch.items.map((item) => ({
        position: item.position,
        itemId: item.itemId,
        status: item.status,
        attempt: item.attempts,
      })),
    }));
  }

  /**
   * The current pending delivery set — all `available` items in original order.
   * Leased items are not included until their lease is swept/released.
   */
  pending() {
    const out = [];
    for (const batch of this._orderedBatches()) {
      for (const item of batch.items) {
        if (item.status === 'available') out.push(itemView(batch, item));
      }
    }
    return out;
  }

  /** Aggregate counters for observability and tests. */
  stats() {
    const items = { total: 0, available: 0, leased: 0, acked: 0 };
    let credentialsActive = 0;
    let credentialsTotal = 0;
    for (const batch of Object.values(this.state.batches)) {
      for (const item of batch.items) {
        items.total += 1;
        items[item.status] = (items[item.status] ?? 0) + 1;
      }
    }
    for (const record of Object.values(this.state.credentials)) {
      credentialsTotal += 1;
      if (record.state === 'active') credentialsActive += 1;
    }
    return {
      batches: Object.keys(this.state.batches).length,
      items,
      credentials: { total: credentialsTotal, active: credentialsActive },
    };
  }
}

export default Broker;
