/**
 * Typed errors thrown by {@link MessageBroker}.
 *
 * Every error carries a stable machine-readable `code` so callers (and tests)
 * can branch on the failure kind without matching on message text.
 */

/** Base class for all broker errors. */
export class BrokerError extends Error {
  /**
   * @param {string} message Human-readable description.
   * @param {string} code    Stable error code (e.g. `SUBSCRIPTION_NOT_FOUND`).
   */
  constructor(message, code = 'BROKER_ERROR') {
    super(message);
    this.name = 'BrokerError';
    this.code = code;
  }
}

/** The referenced subscription does not exist. */
export class SubscriptionNotFoundError extends BrokerError {
  constructor(subscriptionId) {
    super(`Subscription not found: ${subscriptionId}`, 'SUBSCRIPTION_NOT_FOUND');
    this.subscriptionId = subscriptionId;
  }
}

/** A subscription id was already registered. */
export class SubscriptionExistsError extends BrokerError {
  constructor(subscriptionId) {
    super(`Subscription already exists: ${subscriptionId}`, 'SUBSCRIPTION_EXISTS');
    this.subscriptionId = subscriptionId;
  }
}

/** No clear request exists for the given request id. */
export class ClearRequestNotFoundError extends BrokerError {
  constructor(requestId) {
    super(`Clear request not found: ${requestId}`, 'CLEAR_REQUEST_NOT_FOUND');
    this.requestId = requestId;
  }
}

/** The same request id was reused for a different subscription. */
export class ClearRequestConflictError extends BrokerError {
  constructor(requestId, existingSubscriptionId, requestedSubscriptionId) {
    super(
      `Clear request ${requestId} was already submitted for subscription ` +
        `${existingSubscriptionId}, not ${requestedSubscriptionId}`,
      'CLEAR_REQUEST_CONFLICT',
    );
    this.requestId = requestId;
    this.existingSubscriptionId = existingSubscriptionId;
    this.requestedSubscriptionId = requestedSubscriptionId;
  }
}

/** The referenced claim token is unknown (already settled or never issued). */
export class ClaimNotFoundError extends BrokerError {
  constructor(claimId) {
    super(`Claim not found: ${claimId}`, 'CLAIM_NOT_FOUND');
    this.claimId = claimId;
  }
}

/** An option value is invalid (for example a non-positive batch size). */
export class InvalidOptionError extends BrokerError {
  constructor(option, value, reason) {
    super(`Invalid option "${option}": ${String(value)} (${reason})`, 'INVALID_OPTION');
    this.option = option;
    this.value = value;
  }
}

/** A topic name is missing or not a non-empty string. */
export class InvalidTopicError extends BrokerError {
  constructor(topic) {
    super(`Invalid topic: ${String(topic)} (expected a non-empty string)`, 'INVALID_TOPIC');
    this.topic = topic;
  }
}
