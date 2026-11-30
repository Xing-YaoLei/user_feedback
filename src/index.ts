/**
 * Public module entry. Import everything the integrator needs from here:
 *
 *   import { HlcIssuer, FileClockStore } from './src/index.ts';
 */

export { HlcIssuer } from './issuer.ts';
export type {
  IssuanceOptions,
  IssuanceResult,
  IssuerHooks,
  IssuerOptions,
  OverflowWaitEvent,
  OverflowWaitOutcome,
} from './issuer.ts';

export {
  advanceLocal,
  advanceReceive,
  advance,
  assertTimestamp,
  compareTimestamps,
  deinterleave,
  interleave,
  isSaturated,
  isValidLogical,
  isValidPhysical,
  logicalCapacityFor,
  LogicalOverflowError,
  maxLogicalFor,
  MAX_LOGICAL_BITS,
  timestampsEqual,
  toIssued,
  validatePolicy,
  type ClockPolicy,
  type ClockState,
  type InterleavedTimestamp,
  type Issued,
  type LogicalBits,
  type Timestamp,
} from './hlc.ts';

export {
  FileClockStore,
  MemoryClockStore,
  type ClockStore,
  type FileClockStoreOptions,
  type MemoryClockStoreOptions,
} from './store.ts';

export {
  emptyState,
  normalizePersistedState,
  STATE_VERSION,
  type IssuanceRecord,
  type OverflowWait,
  type PersistedState,
} from './state.ts';

export {
  ClockError,
  ClockWriteError,
  InvalidClockStateError,
  InvalidPolicyError,
  InvalidTimestampError,
  InvalidWallClockError,
  IssuanceCancelledError,
  IssuerStoppedError,
  RemoteLeadExceededError,
  type ErrorCode,
} from './errors.ts';
