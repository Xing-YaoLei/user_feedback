/**
 * Error types. Every error carries a stable `code` so callers can branch on it
 * without matching messages.
 */

export type ErrorCode =
  | 'CANCELLED'
  | 'REMOTE_LEAD_EXCEEDED'
  | 'INVALID_TIMESTAMP'
  | 'INVALID_POLICY'
  | 'INVALID_CLOCK_STATE'
  | 'INVALID_WALL_CLOCK'
  | 'CLOCK_WRITE_FAILED'
  | 'ISSUER_STOPPED';

export class ClockError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

/** The caller abandoned the operation before persistence started. */
export class IssuanceCancelledError extends ClockError {
  constructor(message = 'issuance was cancelled before persistence began') {
    super('CANCELLED', message);
  }
}

export class RemoteLeadExceededError extends ClockError {
  readonly remotePhysical: number;
  readonly localWall: number;
  readonly maxRemoteLeadMs: number;

  constructor(remotePhysical: number, localWall: number, maxRemoteLeadMs: number) {
    super(
      'REMOTE_LEAD_EXCEEDED',
      `remote physical ${remotePhysical} leads local wall clock ${localWall} by ` +
        `${remotePhysical - localWall} ms, exceeding the accepted maximum of ${maxRemoteLeadMs} ms`,
    );
    this.remotePhysical = remotePhysical;
    this.localWall = localWall;
    this.maxRemoteLeadMs = maxRemoteLeadMs;
  }
}

export class InvalidTimestampError extends ClockError {
  constructor(message: string) {
    super('INVALID_TIMESTAMP', message);
  }
}

export class InvalidPolicyError extends ClockError {
  constructor(message: string) {
    super('INVALID_POLICY', message);
  }
}

export class InvalidClockStateError extends ClockError {
  constructor(message: string, options?: { cause?: unknown }) {
    super('INVALID_CLOCK_STATE', message, options);
  }
}

export class InvalidWallClockError extends ClockError {
  constructor(message: string, options?: { cause?: unknown }) {
    super('INVALID_WALL_CLOCK', message, options);
  }
}

/** Durable state could not be written. Issuance stops permanently. */
export class ClockWriteError extends ClockError {
  constructor(message: string, options?: { cause?: unknown }) {
    super('CLOCK_WRITE_FAILED', message, options);
  }
}

/** The issuer is poisoned after a write failure (or was closed). */
export class IssuerStoppedError extends ClockError {
  constructor(message: string, options?: { cause?: unknown }) {
    super('ISSUER_STOPPED', message, options);
  }
}
