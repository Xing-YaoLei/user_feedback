import type {
  AnnouncePacket,
  Clock,
  DataPacket,
  DatagramNetwork,
  EndpointId,
  FragmentPacket,
  NackPacket,
  Packet,
  RandomSource,
  RepairPacket,
  SourceId,
} from './types.ts';
import { normalizeRanges } from './ranges.ts';

export interface SourceOptions {
  sourceId: SourceId;
  network: DatagramNetwork;
  clock: Clock;
  /** Reserved for future randomised source-side policy (repair spacing, etc.). */
  random?: RandomSource;
  /** How many most recent data packets are retained for repair. */
  repairWindowSize?: number;
  /**
   * Maximum payload bytes carried by a single datagram. `Uint8Array` payloads
   * larger than this are split into fragment packets that share one logical
   * sequence number. Unset (or smaller payloads) means no fragmentation.
   */
  maxPayloadBytes?: number;
  /** Periodic announcement cadence; `0` disables the periodic timer. */
  announceIntervalMs?: number;
  /** Repairs are multicast by default so every receiver missing the gap benefits. */
  repairMode?: 'multicast' | 'unicast';
  /** Upper bound on repair packets emitted for a single NACK. */
  maxRepairsPerRequest?: number;
  generation?: number;
  autoStart?: boolean;
}

export interface SourceStats {
  readonly generation: number;
  readonly upperBound: number;
  readonly floor: number;
  readonly buffered: number;
  readonly published: number;
  readonly repairsSent: number;
  readonly repairRequests: number;
  readonly deferredRepairs: number;
  readonly unavailableRepairs: number;
  readonly announcesSent: number;
  readonly staleNacksIgnored: number;
  readonly foreignPacketsIgnored: number;
  /** Original (non-repair) fragment packets emitted for oversized payloads. */
  readonly fragmentsSent: number;
}

interface ResolvedSourceOptions {
  sourceId: SourceId;
  network: DatagramNetwork;
  clock: Clock;
  repairWindowSize: number;
  maxPayloadBytes: number | null;
  announceIntervalMs: number;
  repairMode: 'multicast' | 'unicast';
  maxRepairsPerRequest: number;
}

/** Retained message in the repair window: whole payload or its fragments. */
type BufferedMessage =
  | { readonly fragmented: false; readonly payload: unknown }
  | { readonly fragmented: true; readonly fragments: readonly Uint8Array[] };

/**
 * Single sending source for a NACK-based reliable multicast session.
 *
 * The source numbers payloads monotonically per generation, retains the last
 * `repairWindowSize` payloads, answers NACKs for anything still retained, and
 * periodically announces the highest sequence sent plus the oldest sequence it
 * can still repair. NACKs for a previous generation are ignored.
 *
 * `Uint8Array` payloads larger than `maxPayloadBytes` are split into fragment
 * packets that share the message's sequence number; fragment-level NACKs are
 * answered with exactly the requested pieces.
 */
export class MulticastSource {
  private readonly options: ResolvedSourceOptions;
  private generation: number;
  private seq = 0;
  private readonly buffer = new Map<number, BufferedMessage>();
  private readonly counters = {
    published: 0,
    repairsSent: 0,
    repairRequests: 0,
    deferredRepairs: 0,
    unavailableRepairs: 0,
    announcesSent: 0,
    staleNacksIgnored: 0,
    foreignPacketsIgnored: 0,
    fragmentsSent: 0,
  };
  private announceTimer: number | null = null;
  private unsubscribe: (() => void) | null = null;
  private started = false;

  constructor(options: SourceOptions) {
    if (!options.sourceId) throw new Error('MulticastSource: sourceId is required');
    const windowSize = options.repairWindowSize ?? 256;
    if (!Number.isInteger(windowSize) || windowSize < 1) {
      throw new Error('MulticastSource: repairWindowSize must be a positive integer');
    }
    const announceInterval = options.announceIntervalMs ?? 250;
    if (announceInterval < 0 || !Number.isFinite(announceInterval)) {
      throw new Error('MulticastSource: announceIntervalMs must be >= 0');
    }
    const maxPayloadBytes = options.maxPayloadBytes ?? null;
    if (
      maxPayloadBytes !== null &&
      (!Number.isInteger(maxPayloadBytes) || maxPayloadBytes < 1)
    ) {
      throw new Error('MulticastSource: maxPayloadBytes must be a positive integer');
    }
    this.generation = options.generation ?? 1;
    if (!Number.isInteger(this.generation) || this.generation < 1) {
      throw new Error('MulticastSource: generation must be a positive integer');
    }
    this.options = {
      sourceId: options.sourceId,
      network: options.network,
      clock: options.clock,
      repairWindowSize: windowSize,
      maxPayloadBytes,
      announceIntervalMs: announceInterval,
      repairMode: options.repairMode ?? 'multicast',
      maxRepairsPerRequest: options.maxRepairsPerRequest ?? 512,
    };
    if (options.autoStart !== false) this.start();
  }

  get sourceId(): SourceId {
    return this.options.sourceId;
  }

  get currentGeneration(): number {
    return this.generation;
  }

  get upperBound(): number {
    return this.seq;
  }

  get floor(): number {
    return Math.max(1, this.seq - this.options.repairWindowSize + 1);
  }

  get stats(): SourceStats {
    return {
      generation: this.generation,
      upperBound: this.upperBound,
      floor: this.floor,
      buffered: this.buffer.size,
      ...this.counters,
    };
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.unsubscribe = this.options.network.subscribe(this.sourceId, (packet, from) => {
      this.handlePacket(packet, from);
    });
    this.announceNow();
    this.scheduleAnnounce();
  }

  stop(): void {
    this.started = false;
    if (this.announceTimer !== null) {
      this.options.clock.clearTimeout(this.announceTimer);
      this.announceTimer = null;
    }
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /**
   * Publish one payload and return the logical data packet (its sequence
   * number and payload). A `Uint8Array` payload larger than `maxPayloadBytes`
   * is fragmented on the wire: every fragment carries the returned packet's
   * `seq`, its own `fragIndex` and the message's `fragCount`.
   */
  publish(payload: unknown): DataPacket {
    this.seq += 1;
    const packet: DataPacket = {
      kind: 'data',
      sourceId: this.sourceId,
      generation: this.generation,
      seq: this.seq,
      payload,
    };
    const maxPayloadBytes = this.options.maxPayloadBytes;
    if (
      maxPayloadBytes !== null &&
      payload instanceof Uint8Array &&
      payload.byteLength > maxPayloadBytes
    ) {
      const fragments: Uint8Array[] = [];
      for (let offset = 0; offset < payload.byteLength; offset += maxPayloadBytes) {
        fragments.push(payload.slice(offset, offset + maxPayloadBytes));
      }
      this.buffer.set(this.seq, { fragmented: true, fragments });
      this.trimBuffer();
      for (let fragIndex = 0; fragIndex < fragments.length; fragIndex++) {
        const fragment: FragmentPacket = {
          kind: 'fragment',
          sourceId: this.sourceId,
          generation: this.generation,
          seq: this.seq,
          fragIndex,
          fragCount: fragments.length,
          data: fragments[fragIndex]!,
          repair: false,
        };
        this.counters.fragmentsSent += 1;
        this.options.network.broadcast(this.sourceId, fragment);
      }
      this.counters.published += 1;
      return packet;
    }
    this.buffer.set(this.seq, { fragmented: false, payload });
    this.trimBuffer();
    this.counters.published += 1;
    this.options.network.broadcast(this.sourceId, packet);
    return packet;
  }

  private trimBuffer(): void {
    while (this.buffer.size > this.options.repairWindowSize) {
      const oldest = this.buffer.keys().next();
      if (oldest.done === true) break;
      this.buffer.delete(oldest.value);
    }
  }

  /**
   * Start a new generation: sequence numbering restarts at 1, the old repair
   * buffer is dropped, and a fresh announcement is sent immediately.
   */
  restart(): number {
    this.generation += 1;
    this.seq = 0;
    this.buffer.clear();
    this.announceNow();
    return this.generation;
  }

  announceNow(): AnnouncePacket {
    const packet: AnnouncePacket = {
      kind: 'announce',
      sourceId: this.sourceId,
      generation: this.generation,
      upperBound: this.seq,
      floor: this.floor,
    };
    this.counters.announcesSent += 1;
    this.options.network.broadcast(this.sourceId, packet);
    return packet;
  }

  private scheduleAnnounce(): void {
    if (!this.started || this.options.announceIntervalMs <= 0) return;
    this.announceTimer = this.options.clock.setTimeout(() => {
      this.announceTimer = null;
      this.announceNow();
      this.scheduleAnnounce();
    }, this.options.announceIntervalMs);
  }

  private handlePacket(packet: Packet, from: EndpointId): void {
    if (packet.kind !== 'nack') return;
    if (packet.sourceId !== this.sourceId) {
      this.counters.foreignPacketsIgnored += 1;
      return;
    }
    if (packet.generation !== this.generation) {
      this.counters.staleNacksIgnored += 1;
      return;
    }
    this.counters.repairRequests += 1;
    this.serveNack(packet, from);
  }

  private serveNack(nack: NackPacket, from: EndpointId): void {
    const floor = this.floor;
    const upper = this.seq;
    const requested = normalizeRanges(nack.ranges);
    let budget = this.options.maxRepairsPerRequest;
    let unavailable = 0;
    let deferred = 0;

    for (const range of requested) {
      // Anything below the floor is gone; anything above the upper bound has
      // not been sent yet.
      if (range.start < floor) {
        unavailable += Math.min(range.end, floor - 1) - range.start + 1;
      }
      const start = Math.max(range.start, floor);
      const end = Math.min(range.end, upper);
      if (start > end) continue;
      for (let seq = start; seq <= end; seq++) {
        if (budget <= 0) {
          deferred += end - seq + 1;
          break;
        }
        const message = this.buffer.get(seq);
        if (message === undefined) {
          unavailable += 1;
          continue;
        }
        if (!message.fragmented) {
          this.sendRepair(seq, message.payload, from);
          budget -= 1;
          continue;
        }
        const fragments = message.fragments;
        if (budget < fragments.length) {
          // A fragmented message repairs as one packet per fragment; count the
          // unsent pieces plus one per remaining sequence as deferred.
          deferred += fragments.length + (end - seq);
          break;
        }
        for (let fragIndex = 0; fragIndex < fragments.length; fragIndex++) {
          this.sendFragmentRepair(seq, fragIndex, fragments.length, fragments[fragIndex]!, from);
        }
        budget -= fragments.length;
      }
    }

    // Fragment-level requests: the receiver already holds part of the message
    // and asks only for the pieces it is missing.
    for (const ref of nack.fragments ?? []) {
      if (!Number.isInteger(ref.seq) || !Number.isInteger(ref.fragIndex) || ref.fragIndex < 0) {
        continue;
      }
      if (ref.seq < floor || ref.seq > upper) {
        if (ref.seq < floor) unavailable += 1;
        continue;
      }
      const message = this.buffer.get(ref.seq);
      if (message === undefined) {
        unavailable += 1;
        continue;
      }
      if (budget <= 0) {
        deferred += 1;
        continue;
      }
      if (!message.fragmented) {
        // The message was never fragmented here; the whole payload satisfies
        // the request.
        this.sendRepair(ref.seq, message.payload, from);
        budget -= 1;
        continue;
      }
      const data = message.fragments[ref.fragIndex];
      if (data === undefined) {
        unavailable += 1;
        continue;
      }
      this.sendFragmentRepair(ref.seq, ref.fragIndex, message.fragments.length, data, from);
      budget -= 1;
    }

    this.counters.unavailableRepairs += unavailable;
    this.counters.deferredRepairs += deferred;

    // Tell a requester that part of its gap has fallen out of the window so it
    // can resynchronise instead of waiting for repairs that will never come.
    if (unavailable > 0) {
      const announce: AnnouncePacket = {
        kind: 'announce',
        sourceId: this.sourceId,
        generation: this.generation,
        upperBound: this.seq,
        floor,
      };
      this.counters.announcesSent += 1;
      this.options.network.unicast(this.sourceId, from, announce);
    }
  }

  private sendRepair(seq: number, payload: unknown, requester: EndpointId): void {
    const packet: RepairPacket = {
      kind: 'repair',
      sourceId: this.sourceId,
      generation: this.generation,
      seq,
      payload,
    };
    this.counters.repairsSent += 1;
    if (this.options.repairMode === 'unicast') {
      this.options.network.unicast(this.sourceId, requester, packet);
    } else {
      this.options.network.broadcast(this.sourceId, packet);
    }
  }

  private sendFragmentRepair(
    seq: number,
    fragIndex: number,
    fragCount: number,
    data: Uint8Array,
    requester: EndpointId,
  ): void {
    const packet: FragmentPacket = {
      kind: 'fragment',
      sourceId: this.sourceId,
      generation: this.generation,
      seq,
      fragIndex,
      fragCount,
      data,
      repair: true,
    };
    this.counters.repairsSent += 1;
    if (this.options.repairMode === 'unicast') {
      this.options.network.unicast(this.sourceId, requester, packet);
    } else {
      this.options.network.broadcast(this.sourceId, packet);
    }
  }
}
