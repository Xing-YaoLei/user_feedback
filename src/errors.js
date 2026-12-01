'use strict';

/**
 * Stable error codes for every failure the delivery layer can produce.
 * Callers can switch on `error.code` without parsing messages.
 */
const ErrorCodes = Object.freeze({
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  UNKNOWN_MESSAGE: 'UNKNOWN_MESSAGE',
  DUPLICATE_MESSAGE: 'DUPLICATE_MESSAGE',
  MESSAGE_SEALED: 'MESSAGE_SEALED',
  UNKNOWN_SUBSCRIBER: 'UNKNOWN_SUBSCRIBER',
  DUPLICATE_SUBSCRIBER: 'DUPLICATE_SUBSCRIBER',
  SUBSCRIPTION_CLOSED: 'SUBSCRIPTION_CLOSED',
  UNKNOWN_CLAIM: 'UNKNOWN_CLAIM',
  CLAIM_NOT_OWNED: 'CLAIM_NOT_OWNED',
  CLAIM_EXPIRED: 'CLAIM_EXPIRED',
  CLAIM_USED: 'CLAIM_USED',
  CLAIM_REVOKED: 'CLAIM_REVOKED',
  PAYLOAD_GONE: 'PAYLOAD_GONE',
});

class DeliveryError extends Error {
  /**
   * @param {string} code One of {@link ErrorCodes}.
   * @param {string} message Human readable description.
   * @param {object} [details] Extra machine readable context.
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DeliveryError';
    this.code = code;
    Object.assign(this, details);
  }
}

module.exports = { DeliveryError, ErrorCodes };
