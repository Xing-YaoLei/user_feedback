/**
 * Error used when a pending acquisition is cancelled before it is granted.
 * Cancellation never revokes a credential that has already been granted.
 */
export class LockCancelledError extends Error {
  /**
   * @param {string} message
   * @param {{ path?: string, mode?: string, reason?: unknown }} [details]
   */
  constructor(message, details = {}) {
    super(message);
    this.name = 'LockCancelledError';
    this.code = 'LOCK_CANCELLED';
    this.path = details.path;
    this.mode = details.mode;
    if (details.reason !== undefined) {
      this.reason = details.reason;
    }
  }
}
