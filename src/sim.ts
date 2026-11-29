/**
 * Simulation helpers: a small cluster wired to `ControlledNetwork` plus a
 * Byzantine-member driver that can emit arbitrary (well-formed but hostile)
 * protocol traffic under its own authenticated identity.
 *
 * These helpers are part of the public surface: a caller can reproduce any
 * scenario with its own delivery order, message duplication and crash points.
 */

import { BroadcastNode } from "./kernel.ts";
import type { KernelConfig } from "./kernel.ts";
import type {
  InstanceRef,
  MemberId,
  OutboundMessage,
  ProposalPayload,
  ReadyPayload,
  RelayPayload,
} from "./protocol.ts";
import { ControlledNetwork, seededRandom } from "./transport.ts";
import type { DeliveryOrder, NetworkOptions } from "./transport.ts";
import { canonicalEncode, valueIdFor } from "./value.ts";

export interface DeliveryRecord {
  readonly instance: string;
  readonly value: unknown;
  readonly count: number;
}

export interface ClusterOptions {
  readonly members: readonly MemberId[];
  /** Members that run no kernel; the caller drives them manually. */
  readonly byzantine?: readonly MemberId[];
  readonly config?: KernelConfig;
  readonly random?: () => number;
  readonly extraCopies?: NetworkOptions["extraCopies"];
}

/** One correct member's view: its kernel and everything it delivered. */
export interface MemberView {
  readonly id: MemberId;
  readonly node: BroadcastNode;
  readonly deliveries: DeliveryRecord[];
}

export class Cluster {
  readonly members: readonly MemberId[];
  readonly byzantine: ReadonlySet<MemberId>;
  readonly network: ControlledNetwork;
  readonly #views = new Map<MemberId, MemberView>();

  constructor(options: ClusterOptions) {
    this.members = [...options.members];
    this.byzantine = new Set(options.byzantine ?? []);
    for (const member of this.byzantine) {
      if (!this.members.includes(member)) throw new Error(`byzantine member ${member} not in cluster`);
    }
    this.network = new ControlledNetwork(this.members, {
      random: options.random,
      extraCopies: options.extraCopies,
    });
    for (const member of this.members) {
      if (this.byzantine.has(member)) continue;
      const deliveries: DeliveryRecord[] = [];
      const node = new BroadcastNode({
        self: member,
        members: this.members,
        transport: this.network.transportFor(member),
        deliver: (instance, value) => {
          deliveries.push({ instance, value, count: 1 });
        },
        config: options.config,
      });
      this.#views.set(member, { id: member, node, deliveries });
    }
  }

  get correctMembers(): readonly MemberId[] {
    return this.members.filter((member) => !this.byzantine.has(member));
  }

  get(member: MemberId): MemberView {
    const view = this.#views.get(member);
    if (view === undefined) throw new Error(`${member} is not a correct member of this cluster`);
    return view;
  }

  /** Raw handle used to drive a Byzantine member. */
  adversary(member: MemberId): Adversary {
    if (!this.byzantine.has(member)) throw new Error(`${member} is not declared byzantine`);
    return new Adversary(member, this.members, this.network.transportFor(member));
  }

  /** Deliver traffic until quiescent. */
  drain(order: DeliveryOrder = "fifo"): number {
    return this.network.drainFully(order);
  }

  /** Deliver exactly `steps` packets (may leave traffic queued). */
  stepTimes(steps: number, order: DeliveryOrder = "fifo", rng?: () => number): void {
    const generator = rng ?? seededRandom(1);
    for (let i = 0; i < steps; i += 1) {
      if (!this.network.step(order, generator)) return;
    }
  }

  /** Values delivered by a correct member, one entry per instance. */
  delivered(member: MemberId): DeliveryRecord[] {
    return [...this.get(member).deliveries];
  }

  /**
   * Crash a correct member: its kernel stops processing and the network holds
   * all further traffic to and from it. Queued packets for it are dropped, so
   * the remaining members must finish with the quorum they have.
   */
  crash(member: MemberId): void {
    this.get(member).node.close();
    this.network.hold(member);
    this.network.dropInbound(member);
  }

  /**
   * Agreement check: every correct member that delivered an instance delivered
   * the same value, and no member delivered an instance twice.
   */
  agreement(): { ok: boolean; problems: string[]; delivered: Map<string, unknown> } {
    const problems: string[] = [];
    const firstValue = new Map<string, unknown>();
    for (const member of this.correctMembers) {
      const seen = new Set<string>();
      for (const record of this.get(member).deliveries) {
        if (seen.has(record.instance)) {
          problems.push(`${member} delivered ${record.instance} more than once`);
        }
        seen.add(record.instance);
        if (!firstValue.has(record.instance)) {
          firstValue.set(record.instance, record.value);
        } else if (!sameDeliveredValue(firstValue.get(record.instance), record.value)) {
          problems.push(
            `${member} delivered ${record.instance} with a different value than a peer`,
          );
        }
      }
    }
    return { ok: problems.length === 0, problems, delivered: firstValue };
  }
}

function sameDeliveredValue(a: unknown, b: unknown): boolean {
  try {
    return canonicalEncode(a) === canonicalEncode(b);
  } catch {
    return false;
  }
}

/** A Byzantine member: authenticated as itself, free to send anything. */
export class Adversary {
  readonly id: MemberId;
  readonly #members: readonly MemberId[];
  readonly #transport: ReturnType<ControlledNetwork["transportFor"]>;

  constructor(
    id: MemberId,
    members: readonly MemberId[],
    transport: ReturnType<ControlledNetwork["transportFor"]>,
  ) {
    this.id = id;
    this.#members = members;
    this.#transport = transport;
  }

  /** Propose a value for one of this member's own instances. */
  propose(ref: InstanceRef, value: unknown, targets?: readonly MemberId[]): void {
    const message: OutboundMessage = {
      type: "proposal",
      payload: { ref, value } satisfies ProposalPayload,
    };
    this.#emit(message, targets);
  }

  /** Relay a value claimed for any instance (may be another source's instance). */
  relay(ref: InstanceRef, value: unknown, targets?: readonly MemberId[]): void {
    const message: OutboundMessage = {
      type: "relay",
      payload: { ref, value } satisfies RelayPayload,
    };
    this.#emit(message, targets);
  }

  /** Ready for a value, with the payload attached as the protocol requires. */
  ready(ref: InstanceRef, value: unknown, targets?: readonly MemberId[]): void {
    const message: OutboundMessage = {
      type: "ready",
      payload: {
        ref,
        valueId: valueIdFor(ref, canonicalEncode(value)),
        value,
      } satisfies ReadyPayload,
    };
    this.#emit(message, targets);
  }

  /**
   * Ready for an arbitrary fingerprint, attaching a payload that does not match
   * it. Receivers must reject this outright rather than count it.
   */
  readyMismatched(ref: InstanceRef, valueId: string, value: unknown, targets?: readonly MemberId[]): void {
    const message: OutboundMessage = {
      type: "ready",
      payload: { ref, valueId, value } satisfies ReadyPayload,
    };
    this.#emit(message, targets);
  }

  #emit(message: OutboundMessage, targets?: readonly MemberId[]): void {
    if (targets === undefined) {
      this.#transport.broadcast(message);
      return;
    }
    for (const target of targets) {
      if (target === this.id) continue;
      if (!this.#members.includes(target)) throw new Error(`unknown target ${target}`);
      this.#transport.send(target, message);
    }
  }
}
