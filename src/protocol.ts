/**
 * Wire protocol for the reliable-broadcast state kernel.
 *
 * A broadcast instance is identified by (source, seq). The source is the only
 * member allowed to propose a value for its instance. Every protocol message
 * carries the instance reference and the payload, and every piece of evidence
 * names a value fingerprint that is bound to that instance.
 *
 * The transport authenticates the sender of every message, so a member can
 * never forge another member's proposal, relay or readiness evidence. The
 * transport may reorder and duplicate messages, but eventually delivers every
 * message that was sent between members.
 */

export type MemberId = string;

/** Stable instance id, derived from (source, seq). */
export type InstanceId = string;

export interface InstanceRef {
  /** Member that registered (and may propose for) this instance. */
  readonly source: MemberId;
  /** Source-local monotonically increasing sequence, unique per source. */
  readonly seq: number;
}

export interface ProposalPayload {
  readonly ref: InstanceRef;
  /** Application payload. Compared by canonical value encoding. */
  readonly value: unknown;
}

export interface RelayPayload {
  readonly ref: InstanceRef;
  /** Value being relayed; carries the payload bytes to peers. */
  readonly value: unknown;
}

export interface ReadyPayload {
  readonly ref: InstanceRef;
  /** Fingerprint of `value` under `ref`; the receiver re-derives and checks it. */
  readonly valueId: string;
  /**
   * The payload this readiness is about. Carrying it here lets a member that
   * never saw the proposal (a Byzantine source may withhold it selectively)
   * still deliver the value once readiness is quorate. Receivers reject any
   * READY whose `valueId` does not hash the attached value for this instance,
   * so the payload cannot be swapped for something else.
   */
  readonly value: unknown;
}

export interface ProposalMessage {
  readonly type: "proposal";
  readonly payload: ProposalPayload;
}

export interface RelayMessage {
  readonly type: "relay";
  readonly payload: RelayPayload;
}

export interface ReadyMessage {
  readonly type: "ready";
  readonly payload: ReadyPayload;
}

/** Message as emitted by a protocol participant; carries no sender identity. */
export type OutboundMessage = ProposalMessage | RelayMessage | ReadyMessage;

/** Message as received from the transport, with authenticated sender. */
export type Message = OutboundMessage & { readonly sender: MemberId };

/** Application callback, invoked at most once per instance per member. */
export type Deliverer = (instance: InstanceId, value: unknown) => void;

/**
 * Transport contract.
 *
 * - `send` / `broadcast` are fire-and-forget; the transport records the
 *   authenticated sender itself, so outbound messages cannot impersonate.
 * - `onMessage` installs the delivery handler; `Message.sender` is filled in by
 *   the transport and is trustworthy.
 * - Delivery may be reordered and duplicated, but every message sent between
 *   members is eventually delivered.
 */
export interface Transport {
  readonly localId: MemberId;
  send(to: MemberId, message: OutboundMessage): void;
  broadcast(message: OutboundMessage): void;
  onMessage(handler: (message: Message) => void): void;
}

const MEMBER_ID_PATTERN = /^[A-Za-z0-9_.-]+$/;

/** Validate a member identifier. Restrictive so ids are safe map keys. */
export function assertMemberId(id: unknown): asserts id is MemberId {
  if (typeof id !== "string" || !MEMBER_ID_PATTERN.test(id)) {
    throw new TypeError(`invalid member id: ${String(id)}`);
  }
}

/** Unique instance id. Member ids are restricted to exclude "@". */
export function instanceId(ref: InstanceRef): InstanceId {
  return `${ref.source}@${ref.seq}`;
}

/** Runtime shape check for an instance reference arriving off the wire. */
export function isInstanceRef(value: unknown): value is InstanceRef {
  if (value === null || typeof value !== "object") return false;
  const ref = value as Partial<InstanceRef>;
  return (
    typeof ref.source === "string" &&
    MEMBER_ID_PATTERN.test(ref.source) &&
    typeof ref.seq === "number" &&
    Number.isSafeInteger(ref.seq) &&
    ref.seq >= 0
  );
}
