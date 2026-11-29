/**
 * Public types for the lease-based lock coordinator.
 */

export type LockMode = 'shared' | 'exclusive';

/** A single resource request inside an acquire batch. */
export interface LockRequest {
  resource: string;
  mode: LockMode;
}

/** Result returned for a successfully acquired resource lock. */
export interface AcquiredLock {
  resource: string;
  mode: LockMode;
  /**
   * Strictly increasing per-resource fencing token. Present only when the
   * resulting held mode on that resource is exclusive (new exclusive grant or
   * a shared -> exclusive upgrade).
   */
  fencingToken?: number;
}

/** Why a transaction was aborted / ended. */
export type AbortReason =
  | 'cancelled'
  | 'deadline-exceeded'
  | 'session-expired'
  | 'deadlock-victim';

/** How a transaction ended (commit/rollback are normal completion). */
export type EndReason = AbortReason | 'committed' | 'rolled-back';

/** Error code carried by {@link CoordinatorError}. */
export type CoordinatorErrorCode =
  | 'TRANSACTION_ENDED'
  | 'SESSION_EXPIRED'
  | 'DEADLOCK'
  | 'CANCELLED'
  | 'DEADLINE_EXCEEDED'
  | 'INVALID_REQUEST';

/** Injected clock. The coordinator never reads the wall clock directly. */
export interface Clock {
  now(): number;
}

/** Options for creating a session. */
export interface CreateSessionOptions {
  /** Logical lease length. Session expires at createdAt + leaseLength. */
  leaseLength: number;
  sessionId?: string;
}

/** Options for starting a transaction. */
export interface StartTransactionOptions {
  /** Absolute logical time after which the transaction is aborted. */
  deadline?: number;
  transactionId?: string;
}

/** A snapshot row of a resource's wait queue (head first). */
export interface QueueEntrySnapshot {
  transactionId: string;
  mode: LockMode;
  /** True when this entry upgrades a shared lock the transaction already holds. */
  isUpgrade: boolean;
}

/** A snapshot row of a currently held lock. */
export interface HeldLockSnapshot {
  resource: string;
  mode: LockMode;
  /** Fencing token of the current exclusive holding, when mode is exclusive. */
  fencingToken?: number;
}

/** Emitted whenever a batch (or part of one) is granted. */
export interface GrantEvent {
  type: 'grant';
  transactionId: string;
  locks: ReadonlyArray<AcquiredLock>;
  at: number;
}

/** Emitted exactly once when a transaction ends. */
export interface TransactionEndEvent {
  type: 'transaction-end';
  transactionId: string;
  reason: EndReason;
  at: number;
}

/** One resource handed over in a group transfer, with the credential the
 *  source transaction currently holds for it. */
export interface TransferItem {
  resource: string;
  /** Fencing token the source transaction currently holds on this resource. */
  fencingToken: number;
}

/** A single reason the whole group transfer was rejected. */
export interface TransferBlocker {
  kind:
    | 'pending-request' // a transaction still has a waiting lock batch
    | 'queued-waiter' // another transaction is queued on the resource
    | 'invalid-credential' // the presented fencing token is not the current one
    | 'not-held'; // the source transaction does not hold the resource exclusively
  /** Set when the blocker is tied to one of the two transactions. */
  transactionId?: string;
  /** Set when the blocker is tied to a specific resource. */
  resource?: string;
}

/** Outcome of a group handover attempt. */
export interface TransferResult {
  ok: boolean;
  /** Why the whole group was rejected; empty on success. */
  blockers: TransferBlocker[];
  /**
   * The receiver's new exclusive locks, one per transferred resource, each
   * with its own freshly incremented fencing token. Empty when rejected.
   */
  granted: AcquiredLock[];
}

export type CoordinatorEvent = GrantEvent | TransactionEndEvent;
