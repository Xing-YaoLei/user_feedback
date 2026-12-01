'use strict';

const crypto = require('node:crypto');
const { DeliveryError, ErrorCodes } = require('./errors');

/**
 * Header-first delivery over a single shared body.
 *
 * Model
 * -----
 * A message owns exactly one stored body. Its header is handed out
 * immediately; the body is reachable only through a *claim* (领取凭证) bound to
 * one subscription and one pickup attempt, valid until `issuedAt + ttl`.
 *
 * - `publish()` stores the body once and returns the header.
 * - `issueClaim()` / `dispatch()` hand a subscription a claim.
 * - `openBody()` exchanges a live claim for a chunked reader. A claim is
 *   single-use. A reader that opened successfully is independent of the claim:
 *   it may run to the end or be closed deliberately, even after the claim
 *   expires.
 * - Once a claim expires (`now >= expiresAt`) it can no longer open a *new*
 *   reader; a fresh claim may be issued for the next pickup attempt and reads
 *   the body from byte 0 again.
 *
 * Retention
 * ---------
 * Before the body is reclaimed, *both* of these must be accounted for:
 *   1. every subscription that could still receive the message, and
 *   2. every reader that is already open (plus opens still in flight).
 *
 * A subscription that is acked (`确认`) or unsubscribed is no longer a
 * possible receiver. A subscription that has merely timed out (`超时`) has not
 * received the message, so it remains a possible receiver and keeps the body
 * available for a retry. A live (unexpired, unused) claim also keeps the body,
 * because it may still become a reader.
 *
 * Readers are the second category: they keep the body until they finish or are
 * closed, no matter what the subscriptions do. That is why acking one
 * subscription and timing out another never interrupts a read that already
 * opened, and why the timed-out subscription can still obtain a fresh claim
 * and read the whole body from the beginning.
 *
 * `seal()` freezes the subscription set (no new subscribers or claims) but
 * honours claims and readers that already exist. When every registered
 * subscription has acked or been removed the message seals itself, and the body
 * is reclaimed as soon as no live claim and no reader remains.
 */

const ClaimStatus = Object.freeze({
  LIVE: 'live',
  USED: 'used',
  EXPIRED: 'expired',
  REVOKED: 'revoked',
  UNKNOWN: 'unknown',
});

function createDelivery({ store, now, ttl, chunkSize, onError } = {}) {
  if (!store) throw invalid('createDelivery requires a payload store');
  if (typeof now !== 'function') throw invalid('createDelivery requires a now() clock');
  if (!Number.isFinite(ttl) || ttl <= 0) throw invalid('createDelivery requires a positive ttl');
  validateChunkSize(chunkSize, 'chunkSize');
  const defaultChunkSize = chunkSize || store.chunkSize;

  const report =
    onError ||
    ((error) => {
      if (error instanceof DeliveryError) return;
      throw error;
    });

  /** @type {Map<string, Message>} */
  const messages = new Map();
  /** @type {Map<string, object>} Claims that left a message table, still explainable. */
  const tombstones = new Map();
  /** @type {Map<string, Promise<void>>} Settled reclamations of removed messages. */
  const completed = new Map();

  // ---- records -----------------------------------------------------------

  class Claim {
    constructor({ token, messageId, subscriberId, attempt, issuedAt, expiresAt }) {
      this.token = token;
      this.messageId = messageId;
      this.subscriberId = subscriberId;
      this.attempt = attempt;
      this.issuedAt = issuedAt;
      this.expiresAt = expiresAt;
    }

    /** True while this credential may still open a reader. */
    get live() {
      return now() < this.expiresAt;
    }

    status() {
      return now() >= this.expiresAt ? ClaimStatus.EXPIRED : ClaimStatus.LIVE;
    }

    view() {
      const at = now();
      return Object.freeze({
        token: this.token,
        messageId: this.messageId,
        subscriberId: this.subscriberId,
        attempt: this.attempt,
        issuedAt: this.issuedAt,
        expiresAt: this.expiresAt,
        remainingMs: Math.max(0, this.expiresAt - at),
        status: this.status(),
      });
    }
  }

  class Subscriber {
    constructor({ id, messageId, onAck, onTimeout }) {
      this.id = id;
      this.messageId = messageId;
      /** Terminal: acked or unsubscribed, so it cannot receive the message. */
      this.terminal = false;
      this.removed = false;
      this.attempts = 0;
      this.outcomes = [];
      this.currentClaim = null;
      this.onAck = onAck;
      this.onTimeout = onTimeout;
    }

    /** True when the newest outcome already recorded is this kind. */
    lastOutcomeIs(result) {
      const last = this.outcomes[this.outcomes.length - 1];
      return Boolean(last && last.result === result && last.attempt === this.attempts);
    }

    /** A possible receiver can still be handed a claim for a new round. */
    get possibleReceiver() {
      return !this.terminal && !this.removed;
    }
  }

  class Message {
    constructor({ id, payloadId, size, readChunk }) {
      this.id = id;
      this.payloadId = payloadId;
      this.size = size;
      this.chunkSize = readChunk;
      this.sealed = false;
      this.everSubscribed = false;
      /** @type {Map<string, Subscriber>} */
      this.subscribers = new Map();
      /** @type {Map<string, Claim>} */
      this.claims = new Map();
      /** @type {Set<Reader>} */
      this.readers = new Set();
      this.opening = 0;
      this.baseHeld = true;
      this.removal = null;
      this.reclaimed = deferred();
    }

    liveClaims() {
      return [...this.claims.values()].filter((claim) => claim.live);
    }

    possibleReceivers() {
      return [...this.subscribers.values()].filter((subscriber) => subscriber.possibleReceiver);
    }

    /** The first reason the body must stay, or null when it may be reclaimed. */
    blockReason() {
      if (this.opening > 0) return 'open-in-flight';
      if (this.readers.size > 0) return 'open-reader';
      if (this.liveClaims().length > 0) return 'live-claim';
      if (!this.sealed) {
        // Sealing means no new claim can ever be issued, so subscriptions stop
        // being possible receivers at that point.
        if (!this.everSubscribed) return 'awaiting-subscribers';
        if (this.possibleReceivers().length > 0) return 'possible-receiver';
      }
      return null;
    }

    header() {
      return Object.freeze({
        messageId: this.id,
        size: this.size,
        subscriberCount: this.subscribers.size,
        possibleReceivers: this.possibleReceivers().length,
        liveClaims: this.liveClaims().length,
        openReaders: this.readers.size,
        sealed: this.sealed,
      });
    }
  }

  class Reader {
    #message;
    #release;
    #done;
    #iterator;

    constructor({ message, subscriber, claim, stream, release }) {
      this.messageId = message.id;
      this.subscriberId = subscriber.id;
      this.claimToken = claim.token;
      this.attempt = claim.attempt;
      this.bytesRead = 0;
      this.length = message.size;
      this.closed = false;
      this.stream = stream;
      this.#message = message;
      this.#release = release;
      this.#done = false;
      this.#iterator = this.#consume();
    }

    async *#consume() {
      try {
        for await (const chunk of this.stream) {
          this.bytesRead += chunk.length;
          yield chunk;
        }
      } finally {
        this.#finish();
      }
    }

    [Symbol.asyncIterator]() {
      return this.#iterator;
    }

    /** Drains the rest of the body into one Buffer. */
    async readAll() {
      const parts = [];
      for await (const chunk of this) parts.push(chunk);
      return Buffer.concat(parts);
    }

    /** Closes the reader deliberately, before the end of the body. */
    close() {
      this.destroy();
    }

    destroy() {
      if (this.#done) return;
      this.stream.destroy();
      this.#finish();
    }

    #finish() {
      if (this.#done) return;
      this.#done = true;
      this.closed = true;
      this.#message.readers.delete(this);
      this.#release();
      reconcile(this.#message);
    }
  }

  // ---- publishing --------------------------------------------------------

  /**
   * Stores the body exactly once and returns the header.
   *
   * @param {string} messageId
   * @param {string|Buffer|Uint8Array} body
   * @param {object} [options]
   * @param {Array<string|object>} [options.subscribers]
   *   Ids or `{id, ack(payload), timeout(payload)}` descriptors, registered
   *   before the header is returned.
   * @param {number} [options.chunkSize] Default read chunk size for this body.
   * @returns {Readonly<object>} header
   */
  function publish(messageId, body, { subscribers = [], chunkSize: readChunk } = {}) {
    assertId(messageId, 'messageId');
    if (messages.has(messageId)) {
      throw new DeliveryError(ErrorCodes.DUPLICATE_MESSAGE, `message ${messageId} already exists`, {
        messageId,
      });
    }
    validateChunkSize(readChunk, 'chunkSize');
    // Validate every subscriber spec *before* touching the store, so a bad
    // spec cannot leave a stored body behind.
    const normalized = subscribers.map((spec, index) =>
      normalizeSubscriber(messageId, spec, index),
    );
    const seen = new Set();
    for (const spec of normalized) {
      if (seen.has(spec.id)) {
        throw new DeliveryError(
          ErrorCodes.DUPLICATE_SUBSCRIBER,
          `subscriber ${spec.id} is listed twice for ${messageId}`,
          { messageId, subscriberId: spec.id },
        );
      }
      seen.add(spec.id);
    }

    const size = store.put(messageId, body);
    const message = new Message({ id: messageId, payloadId: messageId, size, readChunk });
    // Base reference: the message keeps the body until reclamation.
    if (!store.retain(message.payloadId)) {
      throw new DeliveryError(ErrorCodes.PAYLOAD_GONE, `payload for ${message.id} is gone`, {
        messageId,
      });
    }
    for (const spec of normalized) {
      attachSubscriber(message, spec);
    }
    messages.set(messageId, message);
    reconcile(message);
    return message.header();
  }

  /** Subscribes a new consumer until the message is sealed. */
  function subscribe(messageId, spec) {
    const message = lookup(messageId);
    ensurePresent(message);
    if (message.sealed) {
      throw new DeliveryError(ErrorCodes.MESSAGE_SEALED, `message ${messageId} is sealed`, {
        messageId,
      });
    }
    registerSubscriber(message, spec, message.subscribers.size);
    reconcile(message);
    return message.header();
  }

  function registerSubscriber(message, spec, index) {
    const normalized = normalizeSubscriber(message.id, spec, index);
    if (message.subscribers.has(normalized.id)) {
      throw new DeliveryError(
        ErrorCodes.DUPLICATE_SUBSCRIBER,
        `subscriber ${normalized.id} is already subscribed to ${message.id}`,
        { messageId: message.id, subscriberId: normalized.id },
      );
    }
    return attachSubscriber(message, normalized);
  }

  function attachSubscriber(message, normalized) {
    const subscriber = new Subscriber({ ...normalized, messageId: message.id });
    message.subscribers.set(subscriber.id, subscriber);
    message.everSubscribed = true;
    return subscriber;
  }

  function normalizeSubscriber(messageId, spec, index) {
    if (typeof spec === 'string') {
      assertId(spec, 'subscriber id');
      return { id: spec };
    }
    if (!spec || typeof spec !== 'object') {
      throw new DeliveryError(ErrorCodes.INVALID_ARGUMENT, 'subscriber must be a string or object');
    }
    const id = spec.id == null ? `${messageId}:subscriber:${index}` : spec.id;
    assertId(id, 'subscriber id');
    return {
      id,
      onAck: typeof spec.ack === 'function' ? spec.ack : null,
      onTimeout: typeof spec.timeout === 'function' ? spec.timeout : null,
    };
  }

  // ---- claims ------------------------------------------------------------

  /**
   * Issues a pickup credential for one subscription.
   *
   * A subscription that has acked may still be handed a *new round* claim
   * while the message is unsealed and the body is present; doing so revives
   * it. This keeps the "header, claim, body on demand" loop usable for
   * consumers that confirm one round and later need the body again.
   *
   * @returns {Readonly<object>} claim view
   */
  function issueClaim(messageId, subscriberId) {
    const message = lookup(messageId);
    ensurePresent(message);
    sweep(message);
    if (message.sealed) {
      throw new DeliveryError(ErrorCodes.MESSAGE_SEALED, `message ${messageId} is sealed`, {
        messageId,
      });
    }
    const subscriber = subscriberOf(message, subscriberId);
    if (subscriber.removed) throw closed(subscriber);
    // A new round reactivates an acked subscription.
    subscriber.terminal = false;
    subscriber.attempts += 1;
    const issuedAt = now();
    const claim = new Claim({
      token: crypto.randomBytes(18).toString('base64url'),
      messageId: message.id,
      subscriberId: subscriber.id,
      attempt: subscriber.attempts,
      issuedAt,
      expiresAt: issuedAt + ttl,
    });
    message.claims.set(claim.token, claim);
    subscriber.currentClaim = claim;
    reconcile(message);
    return claim.view();
  }

  /** Header plus a freshly issued claim, the usual header-first handoff. */
  function dispatch(messageId, subscriberId) {
    const header = lookup(messageId).header();
    return Object.freeze({ header, claim: issueClaim(messageId, subscriberId) });
  }

  /**
   * Explains a token without opening anything. Tokens stay explainable after
   * expiry, use, revocation, and message reclamation.
   */
  function inspectClaim(token) {
    if (typeof token !== 'string' || token.length === 0) {
      return Object.freeze({ status: ClaimStatus.UNKNOWN });
    }
    for (const message of messages.values()) {
      const claim = message.claims.get(token);
      if (claim) {
        return Object.freeze({
          status: claim.status(),
          messageId: claim.messageId,
          subscriberId: claim.subscriberId,
          attempt: claim.attempt,
          expiresAt: claim.expiresAt,
        });
      }
    }
    const tomb = tombstones.get(token);
    if (tomb) return Object.freeze({ ...tomb });
    return Object.freeze({ status: ClaimStatus.UNKNOWN });
  }

  // ---- reading -----------------------------------------------------------

  /**
   * Opens a chunked reader.
   *
   * With `claim`, that exact token is consumed. Without it, the subscription's
   * current live claim is reused, otherwise a new claim is issued first.
   *
   * @param {object} [options]
   * @param {string} [options.claim] Explicit claim token.
   * @param {number} [options.chunkSize] Read chunk size in bytes.
   * @returns {Promise<Reader>}
   */
  async function openBody(messageId, subscriberId, { claim: token, chunkSize: readChunk } = {}) {
    const message = messages.get(String(messageId));
    if (!message) {
      // The body may already be gone. If the caller presented a token we still
      // owe them the precise reason it no longer works.
      if (token !== undefined) throw claimMissing(String(token), messageId, subscriberId);
      throw unknownMessage(messageId);
    }
    sweep(message);
    const subscriber = subscriberOf(message, subscriberId);
    if (subscriber.removed) throw closed(subscriber);
    validateChunkSize(readChunk, 'chunkSize');

    let claim;
    if (token === undefined) {
      const current = subscriber.currentClaim;
      if (current && message.claims.get(current.token) === current && current.live) {
        claim = current;
      } else {
        claim = claimFromView(issueClaim(messageId, subscriberId));
      }
    } else {
      claim = message.claims.get(String(token));
      if (!claim) throw claimMissing(String(token), message.id, subscriber.id);
      if (claim.subscriberId !== subscriber.id) {
        throw new DeliveryError(
          ErrorCodes.CLAIM_NOT_OWNED,
          `claim belongs to ${claim.subscriberId}, not ${subscriber.id}`,
          { messageId: message.id, subscriberId: subscriber.id, owner: claim.subscriberId },
        );
      }
      validateClaim(claim, message);
    }
    // Claim/ownership checks come first so a revoked or expired credential is
    // reported as such even if the body has meanwhile been reclaimed.
    ensurePresent(message);

    // Pin before the async open: reclamation can no longer win.
    if (!store.retain(message.payloadId)) {
      throw new DeliveryError(ErrorCodes.PAYLOAD_GONE, `payload for ${message.id} is gone`, {
        messageId: message.id,
      });
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      store.release(message.payloadId);
    };

    // The claim is single-use: consume it before handing out the stream.
    message.claims.delete(claim.token);
    tombstone(claim, ClaimStatus.USED);
    if (subscriber.currentClaim === claim) subscriber.currentClaim = null;

    message.opening += 1;
    let stream;
    try {
      stream = await store.open(message.payloadId, {
        chunkSize: readChunk || message.chunkSize || defaultChunkSize,
      });
    } catch (error) {
      message.opening -= 1;
      release();
      reconcile(message);
      if (error instanceof DeliveryError) throw error;
      throw new DeliveryError(
        ErrorCodes.PAYLOAD_GONE,
        `could not open payload for ${message.id}: ${error && error.message}`,
        { messageId: message.id, cause: error },
      );
    }
    message.opening -= 1;

    const reader = new Reader({ message, subscriber, claim, stream, release });
    message.readers.add(reader);
    reconcile(message);
    return reader;
  }

  /** Convenience: open, drain, and return the whole body. */
  async function readBody(messageId, subscriberId, options) {
    const reader = await openBody(messageId, subscriberId, options);
    return reader.readAll();
  }

  function validateClaim(claim, message) {
    if (claim.status() === ClaimStatus.EXPIRED) {
      throw new DeliveryError(ErrorCodes.CLAIM_EXPIRED, `claim expired at ${claim.expiresAt}`, {
        messageId: message.id,
        subscriberId: claim.subscriberId,
        expiresAt: claim.expiresAt,
      });
    }
  }

  function claimMissing(token, messageId, subscriberId) {
    const known = inspectClaim(token);
    const base = { messageId: String(messageId), subscriberId: String(subscriberId) };
    switch (known.status) {
      case ClaimStatus.USED:
        return new DeliveryError(ErrorCodes.CLAIM_USED, 'claim was already used', base);
      case ClaimStatus.EXPIRED:
        return new DeliveryError(ErrorCodes.CLAIM_EXPIRED, 'claim has expired', {
          ...base,
          expiresAt: known.expiresAt,
        });
      case ClaimStatus.REVOKED:
        return new DeliveryError(ErrorCodes.CLAIM_REVOKED, 'claim was revoked', base);
      default:
        return new DeliveryError(ErrorCodes.UNKNOWN_CLAIM, 'claim was never issued here', base);
    }
  }

  function claimFromView(view) {
    const message = messages.get(view.messageId);
    return message.claims.get(view.token);
  }

  // ---- outcomes ----------------------------------------------------------

  /**
   * Confirms the current pickup round. The subscription is no longer a
   * possible receiver and its outstanding claims are revoked; a later
   * `issueClaim()` can still start a new round while the message is unsealed.
   */
  function ack(messageId, subscriberId) {
    const message = lookup(messageId);
    ensurePresent(message);
    const subscriber = subscriberOf(message, subscriberId);
    if (subscriber.removed) throw closed(subscriber);
    if (subscriber.lastOutcomeIs('ack')) {
      return { changed: false, outcome: lastOutcome(subscriber), header: message.header() };
    }
    const outcome = { result: 'ack', attempt: subscriber.attempts, at: now() };
    subscriber.outcomes.push(outcome);
    subscriber.terminal = true;
    revokeClaims(message, subscriber);
    const callback = subscriber.onAck;
    if (callback) invoke(callback, { messageId: message.id, subscriberId: subscriber.id, ...outcome });
    reconcile(message);
    return { changed: true, outcome, header: message.header() };
  }
  /**
   * Records a missed pickup round. The subscription has *not* received the
   * message, so it stays a possible receiver: the body is kept and a retry can
   * obtain a fresh claim and read from the first byte again.
   */
  function timeout(messageId, subscriberId) {
    const message = lookup(messageId);
    ensurePresent(message);
    const subscriber = subscriberOf(message, subscriberId);
    if (subscriber.removed) throw closed(subscriber);
    if (subscriber.lastOutcomeIs('timeout')) {
      return { changed: false, outcome: lastOutcome(subscriber), header: message.header() };
    }
    const outcome = { result: 'timeout', attempt: subscriber.attempts, at: now() };
    subscriber.outcomes.push(outcome);
    const callback = subscriber.onTimeout;
    if (callback) {
      invoke(callback, { messageId: message.id, subscriberId: subscriber.id, ...outcome });
    }
    reconcile(message);
    return { changed: true, outcome, header: message.header() };
  }

  /** Permanently removes a subscription, revoking any live claims it holds. */
  function unsubscribe(messageId, subscriberId) {
    const message = lookup(messageId);
    ensurePresent(message);
    const subscriber = subscriberOf(message, subscriberId);
    if (subscriber.removed) return message.header();
    revokeClaims(message, subscriber);
    subscriber.removed = true;
    subscriber.terminal = true;
    reconcile(message);
    return message.header();
  }

  /**
   * Freezes the subscription set: no new subscribers, no new claims. Claims
   * and readers that already exist are still honoured.
   */
  function seal(messageId) {
    const message = lookup(messageId);
    if (message.sealed) return message.header();
    message.sealed = true;
    reconcile(message);
    return message.header();
  }

  // ---- reclamation -------------------------------------------------------

  function lastOutcome(subscriber) {
    return subscriber.outcomes.length
      ? subscriber.outcomes[subscriber.outcomes.length - 1]
      : null;
  }

  function revokeClaims(message, subscriber) {
    for (const [token, claim] of [...message.claims]) {
      if (claim.subscriberId !== subscriber.id) continue;
      message.claims.delete(token);
      tombstone(claim, ClaimStatus.REVOKED);
    }
    if (subscriber.currentClaim) subscriber.currentClaim = null;
  }

  /** Drops expired claims from the table, tombstoning them for later inspection. */
  function sweep(message) {
    for (const [token, claim] of [...message.claims]) {
      if (claim.status() !== ClaimStatus.EXPIRED) continue;
      message.claims.delete(token);
      tombstone(claim, ClaimStatus.EXPIRED);
      if (message.subscribers.get(claim.subscriberId)?.currentClaim === claim) {
        message.subscribers.get(claim.subscriberId).currentClaim = null;
      }
    }
  }

  function tombstone(claim, status) {
    tombstones.set(claim.token, {
      status,
      messageId: claim.messageId,
      subscriberId: claim.subscriberId,
      attempt: claim.attempt,
      expiresAt: claim.expiresAt,
    });
  }

  function autoSealIfSettled(message) {
    if (message.sealed || !message.everSubscribed) return;
    if (message.possibleReceivers().length > 0) return;
    // Every registered subscription has acked or been removed.
    message.sealed = true;
  }

  function reconcile(message) {
    if (message.removal) return message.removal;
    sweep(message);
    autoSealIfSettled(message);
    if (message.blockReason()) return null;

    // The body is no longer needed by any subscription or reader. Releasing
    // the base reference lets the store unlink it; the message is reclaimed
    // only once the unlink has actually happened.
    if (message.baseHeld) {
      message.baseHeld = false;
      store.release(message.payloadId);
    }
    const removal = store.removed(message.payloadId).then(() => {
      if (messages.get(message.id) === message) messages.delete(message.id);
      completed.set(message.id, message.reclaimed.promise);
      message.reclaimed.resolve();
    });
    message.removal = removal;
    return removal;
  }

  // ---- observation -------------------------------------------------------

  /** Re-evaluates expiry and reclamation for every message. */
  function maintenance() {
    for (const message of [...messages.values()]) reconcile(message);
    return messages.size;
  }

  function header(messageId) {
    maintenance();
    return lookup(messageId).header();
  }

  /** Snapshot for diagnostics and tests. */
  function state(messageId) {
    maintenance();
    const message = lookup(messageId);
    return {
      ...message.header(),
      payloadId: message.payloadId,
      stored: store.has(message.payloadId),
      blockReason: message.blockReason(),
      reclaimScheduled: Boolean(message.removal),
      subscribers: [...message.subscribers.values()].map((subscriber) => ({
        id: subscriber.id,
        terminal: subscriber.terminal,
        removed: subscriber.removed,
        attempts: subscriber.attempts,
        outcomes: subscriber.outcomes.map((outcome) => ({ ...outcome })),
        currentClaim: subscriber.currentClaim ? subscriber.currentClaim.token : null,
      })),
      claims: [...message.claims.values()].map((claim) => claim.view()),
      readers: message.readers.size,
      opening: message.opening,
    };
  }

  /** True while the message exists and its body is still on disk. */
  function live(messageId) {
    maintenance();
    const message = messages.get(String(messageId));
    return Boolean(message && !message.removal && store.has(message.payloadId));
  }

  /**
   * Resolves once the body has been unlinked. Safe to call before reclamation:
   * the promise settles when the body is eventually removed.
   */
  function reclaimed(messageId) {
    maintenance();
    const message = messages.get(String(messageId));
    if (message) return message.reclaimed.promise;
    return completed.get(String(messageId)) || Promise.resolve();
  }

  function lookup(messageId) {
    const message = messages.get(String(messageId));
    if (!message) throw unknownMessage(messageId);
    return message;
  }

  function unknownMessage(messageId) {
    return new DeliveryError(ErrorCodes.UNKNOWN_MESSAGE, `unknown message ${messageId}`, {
      messageId: String(messageId),
    });
  }

  function ensurePresent(message) {
    if (message.removal || !store.has(message.payloadId) || store.isRemoving(message.payloadId)) {
      throw new DeliveryError(
        ErrorCodes.PAYLOAD_GONE,
        `payload for ${message.id} has been reclaimed`,
        { messageId: message.id },
      );
    }
  }

  function subscriberOf(message, subscriberId) {
    const subscriber = message.subscribers.get(String(subscriberId));
    if (!subscriber) {
      throw new DeliveryError(
        ErrorCodes.UNKNOWN_SUBSCRIBER,
        `subscriber ${subscriberId} is not subscribed to ${message.id}`,
        { messageId: message.id, subscriberId: String(subscriberId) },
      );
    }
    return subscriber;
  }

  function closed(subscriber) {
    return new DeliveryError(
      ErrorCodes.SUBSCRIPTION_CLOSED,
      `subscription ${subscriber.id} was removed`,
      { messageId: subscriber.messageId, subscriberId: subscriber.id },
    );
  }

  function invoke(callback, payload) {
    try {
      const result = callback(payload);
      if (result && typeof result.then === 'function') result.then(null, report);
    } catch (error) {
      report(error);
    }
  }

  return Object.freeze({
    publish,
    subscribe,
    dispatch,
    issueClaim,
    inspectClaim,
    openBody,
    readBody,
    ack,
    timeout,
    unsubscribe,
    seal,
    header,
    state,
    live,
    maintenance,
    reclaimed,
    store,
    get messageCount() {
      return messages.size;
    },
  });
}

function deferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function invalid(message) {
  return new DeliveryError(ErrorCodes.INVALID_ARGUMENT, message);
}

function assertId(value, what) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new DeliveryError(ErrorCodes.INVALID_ARGUMENT, `${what} must be a non-empty string`);
  }
}

function validateChunkSize(value, what) {
  if (value !== undefined && (!Number.isInteger(value) || value <= 0)) {
    throw new DeliveryError(ErrorCodes.INVALID_ARGUMENT, `${what} must be a positive integer`);
  }
}

const createBroker = createDelivery;

module.exports = { createDelivery, createBroker, ClaimStatus };
