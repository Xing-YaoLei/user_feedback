/**
 * Public entry point for the view-switch / backfill module.
 *
 * Typical production wiring:
 *
 *   import { TrustedManager, Survivor, InMemoryTransport } from './src/index.ts';
 *
 * A caller supplies views (trusted membership) and a transport, creates one
 * `Survivor` per member, then drives switches with `manager.requestSwitch()`.
 */
export { TrustedManager, MANAGER_ID } from './manager.ts';
export type {
  ManagerOptions,
  RoundPhase,
  SwitchOutcome,
  ViewSpec,
} from './manager.ts';
export { Survivor, NewSendBlockedError } from './survivor.ts';
export type {
  DeliveredRecord,
  SurvivorEvent,
  SurvivorOptions,
  SurvivorSnapshot,
  SurvivorStatus,
} from './survivor.ts';
export { InMemoryTransport } from './transport.ts';
export type { Transport, Receiver, Interceptor } from './transport.ts';
export { ViewSequenceAllocator, AllocationError } from './allocator.ts';
export { createCluster } from './cluster.ts';
export type { Cluster, ClusterOptions } from './cluster.ts';
export { installDropRules } from './sim.ts';
export type { DropRule, DropLog } from './sim.ts';
export {
  computeUnion,
  computeLost,
  unionPrefixSeq,
  sealDigest,
  ManifestConflictError,
} from './union.ts';
export type { UnionResult } from './union.ts';
export {
  digestPayload,
  digestUnion,
  digestDelivery,
  stableStringify,
  sha256,
} from './digest.ts';
export { freezeManifest, isControlMessage, isViewMessage, sameMemberSet } from './protocol.ts';
export type {
  BackfillRequestMessage,
  BackfillResponseMessage,
  ControlMessage,
  FrozenManifest,
  InventoryEntry,
  ManagementAdapter,
  ManifestMessage,
  NodeId,
  OpenViewMessage,
  Payload,
  RoundAbortMessage,
  RoundFailedMessage,
  SealAckMessage,
  SealedEntry,
  SealedSetMessage,
  SealedViewResult,
  ViewId,
  ViewMessage,
  ViewSwitchRequest,
} from './protocol.ts';
