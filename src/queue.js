import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

/**
 * Stable error codes used by structured, non-throwing receipts.
 *
 * Invalid *input shapes* throw `QueueInputError`. Domain and state conflicts
 * are reported as receipts with `ok: false` and one of these codes.
 */
export const ERROR_CODES = Object.freeze({
  PUBLISH_RECEIPT_UNKNOWN: 'PUBLISH_RECEIPT_UNKNOWN',
  PUBLISH_RECEIPT_MISMATCH: 'PUBLISH_RECEIPT_MISMATCH',
  CONTENT_FROZEN: 'CONTENT_FROZEN',
  VERSION_MISMATCH: 'VERSION_MISMATCH',
  IDEMPOTENCY_KEY_REUSED: 'IDEMPOTENCY_KEY_REUSED',
  CLAIM_NOT_FOUND: 'CLAIM_NOT_FOUND',
  CLAIM_NOT_ACTIVE: 'CLAIM_NOT_ACTIVE',
  UNKNOWN_SUBSCRIPTION: 'UNKNOWN_SUBSCRIPTION',
  INVALID_INPUT: 'INVALID_INPUT',
});

/** Thrown only for malformed input or programmer errors. */
export class QueueInputError extends TypeError {
  constructor(code, message) {
    super(message);
    this.name = 'QueueInputError';
    this.code = code;
  }
}

const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const isObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function requireNonEmptyString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new QueueInputError(
      ERROR_CODES.INVALID_INPUT,
      `${field} must be a non-empty string`,
    );
  }
  return value;
}

function requirePositiveInteger(value, field) {
  if (!Number.isInteger(value) || value < 1) {
    throw new QueueInputError(
      ERROR_CODES.INVALID_INPUT,
      `${field} must be a positive integer`,
    );
  }
  return value;
}

function cloneValue(value, field) {
  try {
    return structuredClone(value);
  } catch (error) {
    throw new QueueInputError(
      ERROR_CODES.INVALID_INPUT,
      `${field} must be structured-cloneable: ${error.message}`,
    );
  }
}

function firstPresent(object, candidates) {
  for (const key of candidates) {
    if (hasOwn(object, key)) return object[key];
  }
  return undefined;
}

function defaultIdFactory(kind) {
  return `${kind}_${randomUUID()}`;
}

function makeClock(now) {
  if (now !== undefined && typeof now !== 'function') {
    throw new QueueInputError(
      ERROR_CODES.INVALID_INPUT,
      'options.now must be a function returning a Date, ISO string, or epoch milliseconds',
    );
  }
  const read = now ?? (() => Date.now());
  return function clock() {
    const raw = read();
    let milliseconds;
    if (raw instanceof Date) {
      milliseconds = raw.getTime();
    } else if (typeof raw === 'number') {
      milliseconds = raw;
    } else if (typeof raw === 'string') {
      milliseconds = Date.parse(raw);
    } else {
      milliseconds = Number.NaN;
    }
    if (!Number.isFinite(milliseconds)) {
      throw new QueueInputError(
        ERROR_CODES.INVALID_INPUT,
        'now() must return a valid Date, ISO string, or finite epoch milliseconds',
      );
    }
    return new Date(milliseconds).toISOString();
  };
}

/**
 * A deterministic clock for tests and simulations.
 *
 *   const clock = createManualClock(1_700_000_000_000);
 *   const queue = createQueue({ now: clock.now });
 *   clock.advance(1000);
 */
export function createManualClock(initialMilliseconds = 0) {
  if (!Number.isFinite(initialMilliseconds)) {
    throw new QueueInputError(
      ERROR_CODES.INVALID_INPUT,
      'initialMilliseconds must be a finite number',
    );
  }
  let current = initialMilliseconds;
  const requireFinite = (milliseconds, method) => {
    if (!Number.isFinite(milliseconds)) {
      throw new QueueInputError(
        ERROR_CODES.INVALID_INPUT,
        `${method}() requires a finite number of milliseconds`,
      );
    }
  };
  return {
    now: () => current,
    peek: () => current,
    advance(milliseconds = 1) {
      requireFinite(milliseconds, 'advance');
      current += milliseconds;
      return current;
    },
    set(milliseconds) {
      requireFinite(milliseconds, 'set');
      current = milliseconds;
      return current;
    },
  };
}

/**
 * Compare two queue receipts by the total order the queue assigned to them.
 *
 * Returns a negative number when `left` happened first, a positive number
 * when `right` happened first, and 0 for the same event. Use this to tell
 * apart a correction and a first claim that arrived "at the same time": the
 * injected clock may give both the same `at` value, but `sequence` is always
 * a strict total order.
 */
export function compareReceipts(left, right) {
  for (const [value, field] of [
    [left, 'left receipt'],
    [right, 'right receipt'],
  ]) {
    if (!isObject(value) || !Number.isInteger(value.sequence)) {
      throw new QueueInputError(
        ERROR_CODES.INVALID_INPUT,
        `${field} must be a receipt with an integer sequence`,
      );
    }
  }
  return left.sequence - right.sequence;
}

/**
 * Create an in-memory message queue with multi-subscription fan-out,
 * pre-claim corrections, first-claim content freezing, and idempotent
 * correction receipts.
 *
 * @param {object} [options]
 * @param {() => number|Date|string} [options.now] injectable clock
 * @param {(kind: string) => string} [options.idFactory] injectable id source
 */
export function createQueue(options = {}) {
  if (!isObject(options)) {
    throw new QueueInputError(
      ERROR_CODES.INVALID_INPUT,
      'createQueue options must be an object',
    );
  }

  const clock = makeClock(options.now);
  const idFactory = options.idFactory ?? defaultIdFactory;
  if (typeof idFactory !== 'function') {
    throw new QueueInputError(
      ERROR_CODES.INVALID_INPUT,
      'options.idFactory must be a function',
    );
  }

  // Messages and correction outcomes are retained for the lifetime of this
  // in-memory queue. That retention is what lets a sender who lost the
  // correction receipt re-submit the same request and get the original
  // outcome back, even after the message has been frozen and fully consumed.
  const messages = new Map(); // messageId -> message
  const publishReceipts = new Map(); // publish receipt id -> message
  const correctionOutcomes = new Map(); // requestId -> { fingerprint, result }
  const subscriptions = new Map(); // subscriptionId -> subscription
  const claims = new Map(); // claimId -> claim record

  let sequenceCounter = 0;
  let positionCounter = 0;

  function nextSequence() {
    sequenceCounter += 1;
    return sequenceCounter;
  }

  function newUniqueId(kind, registry, what) {
    const id = requireNonEmptyString(idFactory(kind), `idFactory('${kind}') result`);
    if (registry.has(id)) {
      throw new QueueInputError(
        ERROR_CODES.INVALID_INPUT,
        `generated ${what} id '${id}' collides with an existing ${what}`,
      );
    }
    return id;
  }

  function failure(sequence, at, fields) {
    return { ok: false, sequence, at, ...fields };
  }

  function storeOutcome(requestId, fingerprint, result) {
    correctionOutcomes.set(requestId, {
      fingerprint: cloneValue(fingerprint, 'idempotency fingerprint'),
      result: cloneValue(result, 'correction result'),
    });
  }

  function normalizeReceiptInput(input) {
    if (typeof input === 'string' || typeof input === 'number') {
      return { receiptId: requireNonEmptyString(String(input), 'publishReceipt'), messageId: null };
    }
    if (!isObject(input)) {
      throw new QueueInputError(
        ERROR_CODES.INVALID_INPUT,
        'publishReceipt must be a publish receipt object or a receipt id',
      );
    }
    const receiptId = requireNonEmptyString(
      firstPresent(input, ['receiptId', 'publishReceiptId', 'id']),
      'publishReceipt.receiptId',
    );
    const rawMessageId = firstPresent(input, ['messageId']);
    const messageId =
      rawMessageId === undefined
        ? null
        : requireNonEmptyString(rawMessageId, 'publishReceipt.messageId');
    return { receiptId, messageId };
  }

  function normalizeCorrectionInput(input) {
    if (!isObject(input)) {
      throw new QueueInputError(
        ERROR_CODES.INVALID_INPUT,
        'correct() requires an object argument',
      );
    }
    const receiptInput = firstPresent(input, [
      'publishReceipt',
      'receipt',
      'publishedReceipt',
    ]);
    if (receiptInput === undefined) {
      throw new QueueInputError(
        ERROR_CODES.INVALID_INPUT,
        'correct() requires the publish receipt (publishReceipt)',
      );
    }
    const expectedVersion = requirePositiveInteger(
      firstPresent(input, ['expectedVersion', 'expectedContentVersion']),
      'expectedVersion',
    );
    const requestId = requireNonEmptyString(
      firstPresent(input, ['requestId', 'correctionId', 'requestKey']),
      'requestId',
    );
    const content = firstPresent(input, [
      'content',
      'newContent',
      'body',
      'payload',
    ]);
    if (content === undefined && !hasOwn(input, 'content')) {
      throw new QueueInputError(
        ERROR_CODES.INVALID_INPUT,
        'correct() requires content',
      );
    }
    return {
      receiptInput,
      expectedVersion,
      requestId,
      content: cloneValue(content, 'content'),
    };
  }

  function normalizeSubscriptionInput(input, optionsArg) {
    let subscriptionId;
    let autoAck = false;

    if (isObject(input)) {
      subscriptionId = requireNonEmptyString(
        firstPresent(input, ['subscriptionId', 'subscriberId', 'id']),
        'subscriptionId',
      );
      if (input.autoAck === true) autoAck = true;
    } else {
      subscriptionId = requireNonEmptyString(input, 'subscriptionId');
    }

    if (optionsArg !== undefined) {
      if (!isObject(optionsArg)) {
        throw new QueueInputError(
          ERROR_CODES.INVALID_INPUT,
          'claim options must be an object',
        );
      }
      if (optionsArg.autoAck === true) autoAck = true;
    }
    return { subscriptionId, autoAck };
  }

  function normalizeClaimReference(input) {
    if (typeof input === 'string' || typeof input === 'number') {
      return requireNonEmptyString(String(input), 'claimId');
    }
    if (isObject(input)) {
      const claimId = firstPresent(input, ['claimId', 'receiptId', 'id']);
      if (claimId !== undefined) {
        return requireNonEmptyString(claimId, 'claimId');
      }
    }
    throw new QueueInputError(
      ERROR_CODES.INVALID_INPUT,
      'ack()/nack() requires a claim receipt or claim id',
    );
  }

  /**
   * Register a subscription for messages published from now on.
   *
   * Re-subscribing an existing id is idempotent. `claim()` for a subscription
   * that was never registered throws `UNKNOWN_SUBSCRIPTION`.
   */
  function subscribe(subscriptionId) {
    const id = requireNonEmptyString(subscriptionId, 'subscriptionId');
    const existing = subscriptions.get(id);
    if (existing) {
      return {
        subscriptionId: id,
        alreadySubscribed: true,
        subscribedAt: existing.subscribedAt,
      };
    }
    const subscribedAt = clock();
    subscriptions.set(id, { id, subscribedAt, deliveries: [] });
    return { subscriptionId: id, alreadySubscribed: false, subscribedAt };
  }

  function unsubscribe(subscriptionId) {
    const id = requireNonEmptyString(subscriptionId, 'subscriptionId');
    return { subscriptionId: id, removed: subscriptions.delete(id) };
  }

  function subscriptionsList() {
    return [...subscriptions.keys()];
  }

  /**
   * Publish a message to all current subscriptions and return its receipt.
   *
   * That receipt is what the sender submits to `correct()`. `position` is the
   * stable delivery rank and never moves when the message is corrected.
   */
  function publish(content, publishOptions = {}) {
    if (!isObject(publishOptions)) {
      throw new QueueInputError(
        ERROR_CODES.INVALID_INPUT,
        'publish options must be an object',
      );
    }
    const body = cloneValue(content, 'content');
    const hasMetadata = hasOwn(publishOptions, 'metadata');
    const metadata = hasMetadata
      ? cloneValue(publishOptions.metadata, 'metadata')
      : undefined;

    const sequence = nextSequence();
    const at = clock();
    const messageId = newUniqueId('message', messages, 'message');
    const receiptId = newUniqueId('publish', publishReceipts, 'publish receipt');
    const position = (positionCounter += 1);

    const message = {
      messageId,
      receiptId,
      position,
      version: 1,
      content: body,
      metadata,
      publishSequence: sequence,
      publishedAt: at,
      frozen: false,
      frozenVersion: null,
      frozenContent: null,
      frozenAtSequence: null,
      frozenAt: null,
      frozenBySubscriptionId: null,
      frozenByClaimId: null,
      claimCount: 0,
      corrections: [],
    };
    messages.set(messageId, message);
    publishReceipts.set(receiptId, message);

    const recipients = [];
    for (const subscription of subscriptions.values()) {
      subscription.deliveries.push({
        messageId,
        position,
        status: 'pending', // pending | in-flight | acked
        attempt: 0,
        lastClaimId: null,
      });
      recipients.push({ subscriptionId: subscription.id, position });
    }

    return {
      ok: true,
      receiptId,
      messageId,
      version: 1,
      position,
      sequence,
      at,
      subscriptions: recipients,
      ...(hasMetadata ? { metadata } : {}),
    };
  }

  /**
   * Correct a published message before any subscription's first successful
   * claim.
   *
   * A successful correction keeps the original delivery position and
   * increments the content version by exactly one.
   *
   * The operation is idempotent on `requestId`: re-submitting the exact same
   * correction returns the stored original outcome unchanged — including the
   * same sequence, timestamp, and version — without applying anything again.
   * This holds even after the message has been frozen and consumed, covering
   * senders who lost the correction receipt.
   */
  function correct(input) {
    const { receiptInput, expectedVersion, requestId, content } =
      normalizeCorrectionInput(input);

    const receiptRef = normalizeReceiptInput(receiptInput);
    const message = publishReceipts.get(receiptRef.receiptId);

    // A replay is resolved before a new ordering event is minted, so the
    // stored outcome comes back byte-for-byte. Publish receipt ids map 1:1 to
    // messages, so the receipt id alone identifies the target; the optional
    // messageId on a receipt object is only a cross-check, not part of the
    // identity of the correction.
    const fingerprint = {
      receiptId: receiptRef.receiptId,
      expectedVersion,
      content,
    };
    const previousOutcome = correctionOutcomes.get(requestId);
    if (previousOutcome) {
      if (!isDeepStrictEqual(previousOutcome.fingerprint, fingerprint)) {
        const sequence = nextSequence();
        const at = clock();
        return failure(sequence, at, {
          code: ERROR_CODES.IDEMPOTENCY_KEY_REUSED,
          message: `requestId '${requestId}' was already used with different correction parameters`,
          requestId,
          receiptId: receiptRef.receiptId,
          messageId: message ? message.messageId : receiptRef.messageId,
        });
      }
      return cloneValue(previousOutcome.result, 'correction result');
    }

    const sequence = nextSequence();
    const at = clock();

    if (!message) {
      const result = failure(sequence, at, {
        code: ERROR_CODES.PUBLISH_RECEIPT_UNKNOWN,
        message: `No message was published with receipt id '${receiptRef.receiptId}'`,
        requestId,
        receiptId: receiptRef.receiptId,
      });
      storeOutcome(requestId, fingerprint, result);
      return cloneValue(result, 'correction result');
    }

    if (receiptRef.messageId !== null && receiptRef.messageId !== message.messageId) {
      const result = failure(sequence, at, {
        code: ERROR_CODES.PUBLISH_RECEIPT_MISMATCH,
        message: `Publish receipt '${receiptRef.receiptId}' belongs to message '${message.messageId}', not '${receiptRef.messageId}'`,
        requestId,
        receiptId: receiptRef.receiptId,
        messageId: message.messageId,
      });
      storeOutcome(requestId, fingerprint, result);
      return cloneValue(result, 'correction result');
    }

    if (message.frozen) {
      const result = failure(sequence, at, {
        code: ERROR_CODES.CONTENT_FROZEN,
        message:
          'Message content is frozen because a subscription already claimed it',
        requestId,
        receiptId: receiptRef.receiptId,
        messageId: message.messageId,
        position: message.position,
        expectedVersion,
        currentVersion: message.frozenVersion,
        version: message.frozenVersion,
        frozenVersion: message.frozenVersion,
        frozenAtSequence: message.frozenAtSequence,
        frozenAt: message.frozenAt,
        frozenBySubscriptionId: message.frozenBySubscriptionId,
        frozenByClaimId: message.frozenByClaimId,
      });
      storeOutcome(requestId, fingerprint, result);
      return cloneValue(result, 'correction result');
    }

    if (message.version !== expectedVersion) {
      const result = failure(sequence, at, {
        code: ERROR_CODES.VERSION_MISMATCH,
        message: `Expected content version ${expectedVersion}, but the current version is ${message.version}`,
        requestId,
        receiptId: receiptRef.receiptId,
        messageId: message.messageId,
        position: message.position,
        expectedVersion,
        currentVersion: message.version,
        version: message.version,
      });
      storeOutcome(requestId, fingerprint, result);
      return cloneValue(result, 'correction result');
    }

    const previousVersion = message.version;
    message.version = previousVersion + 1;
    message.content = content;
    message.corrections.push({
      requestId,
      previousVersion,
      version: message.version,
      sequence,
      at,
    });

    const result = {
      ok: true,
      requestId,
      receiptId: receiptRef.receiptId,
      messageId: message.messageId,
      previousVersion,
      version: message.version,
      content: cloneValue(message.content, 'message content'),
      position: message.position,
      sequence,
      at,
    };
    storeOutcome(requestId, fingerprint, result);
    return cloneValue(result, 'correction result');
  }

  /**
   * Claim the next delivery for a subscription.
   *
   * Deliveries are at-least-once. Claiming returns the earliest non-acked
   * delivery; claiming it again before ack is a redelivery of the same frozen
   * body. `ack` retires the delivery, `nack` makes it immediately eligible
   * again at its original position. `{ autoAck: true }` retires it in one call.
   *
   * The first successful claim of a message by any subscription freezes its
   * content for every subscription. `firstClaim` reports whether this call
   * performed that freeze.
   */
  function claim(subscriptionInput, optionsArg) {
    const { subscriptionId, autoAck } = normalizeSubscriptionInput(
      subscriptionInput,
      optionsArg,
    );
    const subscription = subscriptions.get(subscriptionId);
    if (!subscription) {
      throw new QueueInputError(
        ERROR_CODES.UNKNOWN_SUBSCRIPTION,
        `Unknown subscription '${subscriptionId}'; call subscribe() first`,
      );
    }

    const delivery = subscription.deliveries.find(
      (entry) => entry.status !== 'acked',
    );
    if (!delivery) return null;

    const message = messages.get(delivery.messageId);
    const sequence = nextSequence();
    const at = clock();
    const claimId = newUniqueId('claim', claims, 'claim');

    delivery.attempt += 1;
    delivery.status = 'in-flight';
    delivery.lastClaimId = claimId;

    let firstClaim = false;
    if (!message.frozen) {
      // Freeze at the first successful claim. This claim's sequence is the
      // ordering point visible to correction receipts.
      firstClaim = true;
      message.frozen = true;
      message.frozenVersion = message.version;
      message.frozenContent = cloneValue(message.content, 'message content');
      message.frozenAtSequence = sequence;
      message.frozenAt = at;
      message.frozenBySubscriptionId = subscriptionId;
      message.frozenByClaimId = claimId;
    }
    message.claimCount += 1;

    const claimRecord = {
      claimId,
      subscriptionId,
      messageId: message.messageId,
      delivery,
      sequence,
      at,
      status: autoAck ? 'acked' : 'active',
    };
    claims.set(claimId, claimRecord);

    if (autoAck) delivery.status = 'acked';

    return {
      ok: true,
      claimId,
      subscriptionId,
      messageId: message.messageId,
      content: cloneValue(message.frozenContent, 'message content'),
      version: message.frozenVersion,
      position: message.position,
      attempt: delivery.attempt,
      redelivery: delivery.attempt > 1,
      firstClaim,
      acked: autoAck,
      frozenAtSequence: message.frozenAtSequence,
      sequence,
      at,
    };
  }

  function resolveActiveClaim(input, operation) {
    const claimId = normalizeClaimReference(input);
    const sequence = nextSequence();
    const at = clock();
    const claimRecord = claims.get(claimId);
    if (!claimRecord) {
      return {
        error: failure(sequence, at, {
          code: ERROR_CODES.CLAIM_NOT_FOUND,
          message: `No claim was issued with id '${claimId}'`,
          operation,
          claimId,
        }),
      };
    }
    const { delivery } = claimRecord;
    if (
      delivery.status !== 'in-flight' ||
      delivery.lastClaimId !== claimId ||
      claimRecord.status !== 'active'
    ) {
      return {
        error: failure(sequence, at, {
          code: ERROR_CODES.CLAIM_NOT_ACTIVE,
          message:
            'This claim is no longer active; it was acked, nacked, or superseded by a redelivery',
          operation,
          claimId,
          subscriptionId: claimRecord.subscriptionId,
          messageId: claimRecord.messageId,
          currentDeliveryStatus: delivery.status,
        }),
      };
    }
    return { claimRecord, sequence, at };
  }

  function ack(claimInput) {
    const resolved = resolveActiveClaim(claimInput, 'ack');
    if (resolved.error) return resolved.error;
    const { claimRecord, sequence, at } = resolved;
    claimRecord.status = 'acked';
    claimRecord.delivery.status = 'acked';
    return {
      ok: true,
      claimId: claimRecord.claimId,
      subscriptionId: claimRecord.subscriptionId,
      messageId: claimRecord.messageId,
      status: 'acked',
      sequence,
      at,
    };
  }

  function nack(claimInput) {
    const resolved = resolveActiveClaim(claimInput, 'nack');
    if (resolved.error) return resolved.error;
    const { claimRecord, sequence, at } = resolved;
    claimRecord.status = 'nacked';
    claimRecord.delivery.status = 'pending';
    claimRecord.delivery.lastClaimId = null;
    return {
      ok: true,
      claimId: claimRecord.claimId,
      subscriptionId: claimRecord.subscriptionId,
      messageId: claimRecord.messageId,
      status: 'pending',
      requeuedAtPosition: claimRecord.delivery.position,
      sequence,
      at,
    };
  }

  /** Read-only message inspection for diagnostics and tests. */
  function inspectMessage(messageId) {
    const id = requireNonEmptyString(messageId, 'messageId');
    const message = messages.get(id);
    if (!message) return null;
    return {
      messageId: message.messageId,
      receiptId: message.receiptId,
      position: message.position,
      version: message.version,
      content: cloneValue(message.content, 'message content'),
      frozen: message.frozen,
      frozenVersion: message.frozenVersion,
      frozenAtSequence: message.frozenAtSequence,
      frozenAt: message.frozenAt,
      frozenBySubscriptionId: message.frozenBySubscriptionId,
      frozenByClaimId: message.frozenByClaimId,
      claimCount: message.claimCount,
      correctionCount: message.corrections.length,
      publishedAt: message.publishedAt,
      sequence: message.publishSequence,
    };
  }

  /**
   * Retrieve the stored outcome for a correction request id without
   * re-submitting it. Returns null if that id has never been seen.
   */
  function getCorrection(requestId) {
    const id = requireNonEmptyString(requestId, 'requestId');
    const outcome = correctionOutcomes.get(id);
    return outcome ? cloneValue(outcome.result, 'correction result') : null;
  }

  return Object.freeze({
    publish,
    correct,
    claim,
    ack,
    nack,
    subscribe,
    unsubscribe,
    subscriptions: subscriptionsList,
    inspectMessage,
    getCorrection,
  });
}

/** Alias for discoverability. */
export const createMessageQueue = createQueue;
