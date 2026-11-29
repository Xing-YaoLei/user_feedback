/**
 * Public entry point for the reliable-broadcast state kernel.
 *
 * ```ts
 * import { BroadcastNode, ControlledNetwork, seededRandom } from "./src/index.ts";
 * ```
 */

export { BroadcastNode, CapacityExceededError, MessageTooLargeError } from "./kernel.ts";
export type {
  BroadcastNodeOptions,
  InstanceSummary,
  KernelConfig,
  Metrics,
  ResolvedConfig,
  ValueTally,
} from "./kernel.ts";

export { UnsupportedValueError, ValueTooLargeError } from "./value.ts";
export { canonicalEncode, isValueId, sameValue, valueIdFor } from "./value.ts";

export { assertMemberId, instanceId, isInstanceRef } from "./protocol.ts";
export type {
  Deliverer,
  InstanceId,
  InstanceRef,
  MemberId,
  Message,
  OutboundMessage,
  ProposalMessage,
  ProposalPayload,
  ReadyMessage,
  ReadyPayload,
  RelayMessage,
  RelayPayload,
  Transport,
} from "./protocol.ts";

export { ControlledNetwork, seededRandom } from "./transport.ts";
export type { DeliveryOrder, NetworkOptions } from "./transport.ts";

export { Adversary, Cluster } from "./sim.ts";
export type { ClusterOptions, DeliveryRecord, MemberView } from "./sim.ts";
