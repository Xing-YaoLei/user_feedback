/**
 * Stable error codes thrown by the broker.
 *
 * Consumers can branch on `error.code` instead of matching message text.
 */
export const ErrorCode = Object.freeze({
  /** Invalid arguments passed to a public method. */
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  /** The credential token is not known to this broker. */
  UNKNOWN_CREDENTIAL: 'UNKNOWN_CREDENTIAL',
  /** The credential is not the current lease credential for its item. */
  CREDENTIAL_NOT_CURRENT: 'CREDENTIAL_NOT_CURRENT',
  /** The claim deadline (lease) has been reached. */
  LEASE_EXPIRED: 'LEASE_EXPIRED',
  /** The credential was already used to acknowledge the item. */
  CREDENTIAL_ALREADY_ACKED: 'CREDENTIAL_ALREADY_ACKED',
  /** The credential was already used to reject the item. */
  CREDENTIAL_ALREADY_REJECTED: 'CREDENTIAL_ALREADY_REJECTED',
  /** The requested batch does not exist. */
  BATCH_NOT_FOUND: 'BATCH_NOT_FOUND',
});

/**
 * Error type used for every broker-level failure.
 * `code` is one of {@link ErrorCode}; `details` carries structured context.
 */
export class BrokerError extends Error {
  constructor(message, code = ErrorCode.INVALID_ARGUMENT, details = {}) {
    super(message);
    this.name = 'BrokerError';
    this.code = code;
    this.details = details;
  }
}
