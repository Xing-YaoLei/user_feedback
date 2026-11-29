/**
 * Deterministic, controllable in-memory transport.
 *
 * Nothing is delivered until the driver steps the network, so tests can hold,
 * reorder and duplicate traffic exactly. The transport stamps `sender` from the
 * enqueuing member — a member cannot claim another identity — and deep-copies
 * and freezes every packet, so an adversarial member cannot mutate a queued
 * message after handing it over.
 *
 * Delivery semantics offered here match the contract the kernel assumes:
 * reordering and duplication are possible, but nothing that was sent is ever
 * silently destroyed while `drainFully` runs to quiescence.
 */

import type { MemberId, Message, OutboundMessage, Transport } from "./protocol.ts";

export interface NetworkOptions {
  /** Deterministic PRNG in [0, 1). Used for `shuffle` delivery order. */
  readonly random?: () => number;
  /** Extra copies of each packet delivered to its recipient (duplication). */
  readonly extraCopies?: (from: MemberId, to: MemberId) => number;
}

export type DeliveryOrder = "fifo" | "lifo" | "shuffle";

interface Envelope {
  readonly from: MemberId;
  readonly to: MemberId;
  readonly message: Message;
}

export class ControlledNetwork {
  readonly members: ReadonlySet<MemberId>;
  readonly #inboxes = new Map<MemberId, Envelope[]>();
  readonly #handlers = new Map<MemberId, (message: Message) => void>();
  readonly #options: NetworkOptions;
  readonly #log: Envelope[] = [];
  readonly #held = new Set<MemberId>();
  #closed = false;
  #sent = 0;

  constructor(members: readonly MemberId[], options: NetworkOptions = {}) {
    this.members = new Set(members);
    this.#options = options;
    for (const member of members) this.#inboxes.set(member, []);
  }

  /** The transport handle a given member uses to talk to the rest. */
  transportFor(localId: MemberId): Transport {
    if (!this.members.has(localId)) throw new Error(`unknown member ${localId}`);
    return {
      localId,
      send: (to: MemberId, message: OutboundMessage): void => {
        this.enqueue(localId, to, message);
      },
      broadcast: (message: OutboundMessage): void => {
        for (const other of this.members) {
          if (other !== localId) this.enqueue(localId, other, message);
        }
      },
      onMessage: (handler: (message: Message) => void): void => {
        this.#handlers.set(localId, handler);
      },
    };
  }

  /** Total packets enqueued so far. */
  get sentCount(): number {
    return this.#sent;
  }

  /** Packets queued but not yet delivered. */
  get pending(): number {
    let total = 0;
    for (const inbox of this.#inboxes.values()) total += inbox.length;
    return total;
  }

  /** Every packet delivered so far, in delivery order. */
  get delivered(): readonly Readonly<Envelope>[] {
    return this.#log;
  }

  /** Deliver one packet according to `order`; returns false when idle. */
  step(order: DeliveryOrder = "fifo", rng: () => number = this.#options.random ?? Math.random): boolean {
    const candidates: Array<{ inbox: Envelope[]; index: number }> = [];
    for (const inbox of this.#inboxes.values()) {
      if (inbox.length === 0) continue;
      candidates.push({ inbox, index: order === "lifo" ? inbox.length - 1 : 0 });
    }
    if (candidates.length === 0) return false;
    const chosen =
      order === "shuffle"
        ? candidates[Math.min(candidates.length - 1, Math.floor(rng() * candidates.length))]
        : candidates[0];
    const [envelope] = chosen.inbox.splice(chosen.index, 1);
    this.#deliver(envelope);
    return true;
  }

  /**
   * Drain until no packet remains *and* no handler enqueues new ones, so a
   * cascade of protocol rounds completes in one call.
   */
  drainFully(
    order: DeliveryOrder = "fifo",
    rng: () => number = this.#options.random ?? Math.random,
    maxSteps = 1_000_000,
  ): number {
    let steps = 0;
    while (steps < maxSteps) {
      if (!this.step(order, rng)) {
        if (this.pending === 0) break;
        throw new Error("delivery made no progress");
      }
      steps += 1;
    }
    if (steps >= maxSteps) throw new Error(`drainFully exceeded ${maxSteps} steps`);
    return steps;
  }

  /** Close the network: further sends throw. Used to assert no stray traffic. */
  close(): void {
    this.#closed = true;
  }

  /**
   * Hold all traffic to and from a member: a crash from the network's point of
   * view. Held packets stay queued (they are not destroyed), but nothing is
   * delivered to or enqueued by that member until `release` is called.
   */
  hold(member: MemberId): void {
    if (!this.members.has(member)) throw new Error(`unknown member ${member}`);
    this.#held.add(member);
  }

  release(member: MemberId): void {
    this.#held.delete(member);
  }

  /** Drop packets addressed to `member` that are currently queued. */
  dropInbound(member: MemberId): void {
    const inbox = this.#inboxes.get(member);
    if (inbox !== undefined) inbox.length = 0;
  }

  private enqueue(from: MemberId, to: MemberId, message: OutboundMessage): void {
    if (this.#closed) throw new Error("network closed");
    if (!this.members.has(to)) throw new Error(`unknown recipient ${to}`);
    if (from === to) throw new Error("members must not send to themselves");
    const inbox = this.#inboxes.get(to);
    if (inbox === undefined) throw new Error(`no inbox for ${to}`);
    if (message === null || typeof message !== "object") {
      throw new TypeError("message must be an object");
    }
    if (this.#held.has(from) || this.#held.has(to)) return;
    const frozen = deepFreeze(structuredClone(message));
    inbox.push({ from, to, message: { ...frozen, sender: from } as Message });
    this.#sent += 1;
  }

  #deliver(envelope: Envelope): void {
    if (this.#held.has(envelope.to) || this.#held.has(envelope.from)) return;
    this.#log.push(envelope);
    const handler = this.#handlers.get(envelope.to);
    if (handler === undefined) return;
    const extra = Math.max(0, this.#options.extraCopies?.(envelope.from, envelope.to) ?? 0);
    for (let i = 0; i <= extra; i += 1) handler(envelope.message);
  }
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    Object.freeze(value);
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

/** Small deterministic PRNG (mulberry32) for reproducible adversarial orders. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
