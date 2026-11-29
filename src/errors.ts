/**
 * Runtime error hierarchy. All errors are ordinary classes (erasable syntax friendly).
 */

/** Base class for every error raised deliberately by the runtime. */
export class ActorRuntimeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ActorRuntimeError';
  }
}

/**
 * Thrown when a handler keeps using a turn context after the turn was committed
 * (the segment suspended waiting for a downstream call) or otherwise ended.
 */
export class TurnEndedError extends ActorRuntimeError {
  constructor(actorId: string, turnSeq: number, messageOverride?: string) {
    super(
      messageOverride ??
        `Actor "${actorId}" turn #${turnSeq} has already ended: state access is only ` +
          `valid inside the live turn. Re-acquire a new turn after the awaited call returns.`,
    );
    this.name = 'TurnEndedError';
  }
}

/** Thrown when a message cannot enter because its call chain is not allowed re-entry. */
export class ActorBusyError extends ActorRuntimeError {
  constructor(actorId: string, messageOverride?: string) {
    super(
      messageOverride ??
        `Actor "${actorId}" is suspended on another call chain; the message has been queued.`,
    );
    this.name = 'ActorBusyError';
  }
}

/** Raised for calls that are removed before they enter (cancelled upstream). */
export class CancelledError extends ActorRuntimeError {
  constructor(reason: string) {
    super(`Cancelled: ${reason}`);
    this.name = 'CancelledError';
  }
}

/**
 * Raised when a reply comes back for a continuation that has already settled,
 * or for an actor generation that has since been unloaded and reactivated.
 */
export class StaleReplyError extends ActorRuntimeError {
  constructor(message: string) {
    super(message);
    this.name = 'StaleReplyError';
  }
}

/** Raised when the injected StateStore rejects an optimistic (versioned) save. */
export class StateConflictError extends ActorRuntimeError {
  constructor(
    actorId: string,
    expectedVersion: number,
    actualVersion: number,
    messageOverride?: string,
  ) {
    super(
      messageOverride ??
        `State conflict for actor "${actorId}": expected version ${expectedVersion}, ` +
          `store is at version ${actualVersion}.`,
    );
    this.name = 'StateConflictError';
  }
}

/** Raised for reminder misuse: bad input or a store without reminder support. */
export class ReminderError extends ActorRuntimeError {
  constructor(message: string) {
    super(message);
    this.name = 'ReminderError';
  }
}
