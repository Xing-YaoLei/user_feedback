/**
 * Wire protocol shared by the multicast source and its receivers.
 *
 * Every packet is a plain, JSON-serialisable object so a caller-provided
 * datagram adapter can encode/decode it (JSON, MessagePack, UDP payload, ...).
 * All sequence numbers are 1-based and monotonic within one
 * (sourceId, generation) pair.
 */

export type Range = {
  readonly start: number;
  readonly end: number;
};

export type SourceId = string;
export type EndpointId = string;

export interface DataPacket {
  readonly kind: 'data';
  readonly sourceId: SourceId;
  readonly generation: number;
  readonly seq: number;
  readonly payload: unknown;
}

export interface RepairPacket {
  readonly kind: 'repair';
  readonly sourceId: SourceId;
  readonly generation: number;
  readonly seq: number;
  readonly payload: unknown;
}

/**
 * One fragment of a byte payload that exceeded the source's per-packet
 * payload limit. All fragments of one logical message share the message's
 * `seq`; `fragIndex` (0-based) plus `fragCount` identify the piece inside the
 * message, so a receiver can reassemble and can ask for exactly the pieces it
 * is missing. `data` is a binary chunk — a datagram adapter must carry
 * `Uint8Array` (or encode it) rather than plain JSON.
 */
export interface FragmentPacket {
  readonly kind: 'fragment';
  readonly sourceId: SourceId;
  readonly generation: number;
  /** Logical message sequence number this fragment belongs to. */
  readonly seq: number;
  /** 0-based position of this fragment inside the message. */
  readonly fragIndex: number;
  /** Total number of fragments the message was split into. */
  readonly fragCount: number;
  readonly data: Uint8Array;
  /** True when emitted in answer to a NACK rather than as the original send. */
  readonly repair: boolean;
}

/** Reference to one missing fragment inside a partially received message. */
export interface FragmentRef {
  readonly seq: number;
  readonly fragIndex: number;
}

/**
 * Periodic source announcement. `upperBound` is the highest sequence number
 * ever emitted for this generation, `floor` is the oldest sequence number
 * still held in the repair window. A receiver whose next expected sequence is
 * below `floor` can no longer repair the gap and must resynchronise.
 */
export interface AnnouncePacket {
  readonly kind: 'announce';
  readonly sourceId: SourceId;
  readonly generation: number;
  readonly upperBound: number;
  readonly floor: number;
}

/**
 * Negative acknowledgement. NACKs are emitted on the multicast feedback
 * channel (not unicast) on purpose: peers observe them and can defer their own
 * request for an overlapping gap.
 */
export interface NackPacket {
  readonly kind: 'nack';
  readonly sourceId: SourceId;
  readonly generation: number;
  readonly receiverId: EndpointId;
  readonly ranges: readonly Range[];
  /**
   * Missing fragments of partially received messages. A receiver that already
   * holds some fragments of a message asks only for the pieces it lacks
   * instead of re-requesting the whole sequence number.
   */
  readonly fragments?: readonly FragmentRef[];
  /** Source repair floor as observed by the receiver when the NACK was made. */
  readonly floor: number;
  /** Highest sequence the receiver had observed when the NACK was made. */
  readonly upperBound: number;
}

export type Packet = DataPacket | RepairPacket | FragmentPacket | AnnouncePacket | NackPacket;

export type PacketHandler = (packet: Packet, from: EndpointId) => void;

export interface Clock {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): number;
  clearTimeout(handle: number): void;
}

/**
 * Delivery adapter. `broadcast` is the multicast channel for data, repairs and
 * announcements; receivers also use it for NACK feedback. `unicast` is
 * available for point-to-point repair delivery. Both may drop, duplicate,
 * delay or reorder packets. `subscribe` returns an unsubscribe function.
 */
export interface DatagramNetwork {
  broadcast(from: EndpointId, packet: Packet): void;
  unicast(from: EndpointId, to: EndpointId, packet: Packet): void;
  subscribe(endpointId: EndpointId, handler: PacketHandler): () => void;
}

/** Injectable random source; must return a number in [0, 1). */
export type RandomSource = () => number;
