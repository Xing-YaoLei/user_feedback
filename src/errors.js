/**
 * Error types for the temporary queue grace / same-name rebuild module.
 *
 * All errors carry a stable machine-readable `code` so callers and tests can
 * branch on the failure class instead of matching message text.
 *
 * @module temp-queue/errors
 */

/** Base class for every error thrown by this module. */
export class QueueManagerError extends Error {
  /**
   * @param {string} message Human-readable error message.
   * @param {string} code Stable error code (see the exported `ErrorCodes`).
   * @param {object} [details] Structured context attached to the error.
   */
  constructor(message, code = 'QUEUE_MANAGER_ERROR', details = {}) {
    super(message);
    this.name = 'QueueManagerError';
    this.code = code;
    Object.assign(this, details);
    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, QueueManagerError);
    }
  }
}

/** Stable error codes used across the module. */
export const ErrorCodes = Object.freeze({
  INVALID_OPTION: 'INVALID_OPTION',
  INVALID_QUEUE_NAME: 'INVALID_QUEUE_NAME',
  QUEUE_CLOSED: 'QUEUE_CLOSED',
  SUBSCRIPTION_EXISTS: 'SUBSCRIPTION_EXISTS',
  SUBSCRIPTION_NOT_FOUND: 'SUBSCRIPTION_NOT_FOUND',
});

/** An option failed validation. */
export class InvalidOptionError extends QueueManagerError {
  /**
   * @param {string} optionName
   * @param {*} value
   * @param {string} expected
   */
  constructor(optionName, value, expected) {
    super(
      `Invalid option "${optionName}": ${expected} (received ${formatValue(value)})`,
      ErrorCodes.INVALID_OPTION,
      { optionName, value, expected },
    );
    this.name = 'InvalidOptionError';
  }
}

/** A queue name is missing or malformed. */
export class InvalidQueueNameError extends QueueManagerError {
  /** @param {*} name */
  constructor(name) {
    super(
      `Invalid queue name: expected a non-empty string (received ${formatValue(name)})`,
      ErrorCodes.INVALID_QUEUE_NAME,
      { name },
    );
    this.name = 'InvalidQueueNameError';
  }
}

/**
 * An operation was attempted on a queue instance that has already ended
 * (grace exhausted, explicit close, replacement or manager disposal).
 *
 * Note: pending `get()` calls do NOT throw — they settle with a
 * `{ outcome: 'closed' }` result (see {@link QueueInstance#get}).
 */
export class QueueClosedError extends QueueManagerError {
  /**
   * @param {object} info
   * @param {string} info.name Queue name.
   * @param {number} info.generation Generation of the closed instance.
   * @param {string} [info.reason] Close reason.
   * @param {string} [info.operation] Operation that was rejected.
   */
  constructor({ name, generation, reason = null, operation = 'operation' }) {
    super(
      `Queue "${name}" generation ${generation} is closed${reason ? ` (${reason})` : ''}; ` +
        `${operation} was rejected on the stale instance`,
      ErrorCodes.QUEUE_CLOSED,
      { name, generation, reason, operation },
    );
    this.name = 'QueueClosedError';
  }
}

/** A subscription id is already active on the queue instance. */
export class SubscriptionExistsError extends QueueManagerError {
  /**
   * @param {string} subscriptionId
   * @param {string} name
   * @param {number} generation
   */
  constructor(subscriptionId, name, generation) {
    super(
      `Subscription "${subscriptionId}" already exists on queue "${name}" generation ${generation}`,
      ErrorCodes.SUBSCRIPTION_EXISTS,
      { subscriptionId, name, generation },
    );
    this.name = 'SubscriptionExistsError';
  }
}

/** A subscription id does not exist on the instance. */
export class SubscriptionNotFoundError extends QueueManagerError {
  /**
   * @param {string} subscriptionId
   * @param {string} name
   * @param {number} generation
   */
  constructor(subscriptionId, name, generation) {
    super(
      `Subscription "${subscriptionId}" not found on queue "${name}" generation ${generation}`,
      ErrorCodes.SUBSCRIPTION_NOT_FOUND,
      { subscriptionId, name, generation },
    );
    this.name = 'SubscriptionNotFoundError';
  }
}

/** @param {*} value */
function formatValue(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
