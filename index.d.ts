/**
 * Type declarations for tree-resource-lock.
 */

export type LockMode = 'shared' | 'maintenance';

export interface LockRequestOptions {
  /** Abort a request while it is still waiting. Ignored after grant. */
  signal?: AbortSignal;
  /** Maximum time to wait, measured by the injected timer adapters. */
  timeout?: number;
}

export interface AcquireOptions extends LockRequestOptions {
  /** Defaults to `'shared'`. */
  mode?: LockMode;
}

export interface LockEntry {
  id: number;
  path: string;
  mode: LockMode;
}

export interface LockState {
  pending: LockEntry[];
  holders: LockEntry[];
}

export interface JournalEntry extends LockEntry {
  seq: number;
  event: 'enqueue' | 'grant' | 'cancel' | 'release';
  reason?: unknown;
}

export interface TreeLockOptions {
  setTimeout?: (callback: () => void, delayMs: number) => unknown;
  clearTimeout?: (handle: any) => void;
  journalLimit?: number;
}

export declare class LockCredential {
  readonly id: number;
  readonly path: string;
  readonly mode: LockMode;
  readonly segments: readonly string[];
  readonly released: boolean;
  /** Release the credential; returns `false` if already released. */
  release(): boolean;
  toString(): string;
}

export declare class LockCancelledError extends Error {
  readonly code: 'LOCK_CANCELLED';
  readonly path?: string;
  readonly mode?: LockMode;
  readonly reason?: unknown;
  constructor(
    message: string,
    details?: { path?: string; mode?: LockMode; reason?: unknown },
  );
}

export declare const Mode: {
  readonly Shared: 'shared';
  readonly Maintenance: 'maintenance';
};

export declare class TreeLock {
  constructor(options?: TreeLockOptions);
  readonly pendingCount: number;
  readonly holderCount: number;
  read(
    path: string | readonly string[],
    options?: LockRequestOptions,
  ): Promise<LockCredential>;
  maintain(
    path: string | readonly string[],
    options?: LockRequestOptions,
  ): Promise<LockCredential>;
  acquire(
    path: string | readonly string[],
    options?: AcquireOptions,
  ): Promise<LockCredential>;
  release(credential: LockCredential): boolean;
  state(): LockState;
  journal(): JournalEntry[];
  whenIdle(): Promise<void>;
}

export declare function normalizePath(
  path: string | readonly string[],
): readonly string[];

export declare function pathToString(
  path: string | readonly string[],
): string;

export declare function segmentsOverlap(
  a: readonly string[],
  b: readonly string[],
): boolean;

export declare function pathsOverlap(
  a: string | readonly string[],
  b: string | readonly string[],
): boolean;
