/**
 * Reliable broadcast state kernel (Bracha-style) for n = 3f + 1 members.
 *
 * For an instance (source S, seq k) the protocol runs:
 *
 *   1. PROPOSAL(S,k,v)    only S may send it; a correct member accepts the
 *      first proposal it sees for the instance and ignores later ones, so a
 *      forking source cannot make it relay two different values.
 *   2. RELAY(S,k,v)       a correct member relays the accepted proposal once
 *      and sends at most one relay per instance, ever. Relays carry the payload.
 *   3. READY(S,k,valueId) sent at most once, when either
 *        (a) a relay quorum (2f+1 distinct senders) for valueId is observed, or
 *        (b) a ready quorum (f+1 distinct senders) for valueId is observed.
 *      A READY names exactly one value; readiness is amplification, never proof.
 *   4. DELIVER(v)         only with 2f+1 distinct READY senders for valueId,
 *      where valueId is bound to the instance and the payload is known. This is
 *      the only call into the application, and it happens once per instance.
 *
 * Safety: two delivery quorums (2f+1 each) intersect in >= f+1 members and
 * therefore in a correct member, which readies at most one value per instance.
 * Hence at most one value is ever delivered. Once one correct member delivers,
 * the f+1 correct matching READYs make every other correct member ready the
 * same value and reach its own delivery quorum; the payload travels with the
 * correct members' broadcast relays, which the transport delivers.
 *
 * Evidence accounting: every threshold is a set of distinct authenticated
 * senders *for one valueId*. Repeated messages from one member count once, and
 * evidence for value A never contributes to the threshold for value B.
 *
 * Bounded resources and admission:
 *   - Every inbound/outbound message is checked against `maxMessageBytes`;
 *     canonical payload encoding stops at that budget, so hostile input cannot
 *     force unbounded work or memory.
 *   - Protocol state exists only for admitted instances: local broadcasts,
 *     proposals from the instance's source, or instances whose relay/ready
 *     evidence crossed an admission threshold (which implies a correct member
 *     engaged, so faulty members alone cannot fill the table).
 *   - Traffic for not-yet-admitted instances is held in a bounded `pending`
 *     evidence cache. It is not protocol state and cannot occupy instance
 *     slots. Each member has its own eviction quota, so one flooding member can
 *     only ever evict *its own* early evidence: a Byzantine flood cannot drop
 *     the early relay/ready that another member needs for an admitted instance.
 *   - At most `maxActiveInstances` instances hold protocol state. Local
 *     broadcasts beyond that are rejected with `CapacityExceededError`; an
 *     admitted instance always keeps processing its own protocol messages.
 */

import { assertMemberId, instanceId, isInstanceRef } from "./protocol.ts";
import type {
  Deliverer,
  InstanceId,
  InstanceRef,
  MemberId,
  Message,
  ReadyPayload,
  RelayPayload,
  Transport,
} from "./protocol.ts";
import {
  canonicalEncode,
  isValueId,
  UnsupportedValueError,
  utf8Bytes,
  ValueTooLargeError,
  valueIdFor,
} from "./value.ts";

export { UnsupportedValueError, ValueTooLargeError } from "./value.ts";

export interface BroadcastNodeOptions {
  readonly self: MemberId;
  readonly members: readonly MemberId[];
  readonly transport: Transport;
  /** Invoked at most once per instance per member. */
  readonly deliver: Deliverer;
  readonly config?: KernelConfig;
}

/** Thrown by `broadcast` when the member is already at `maxActiveInstances`. */
export class CapacityExceededError extends Error {
  readonly limit: number;

  constructor(limit: number) {
    super(`broadcast rejected: ${limit} active instance(s) already in progress`);
    this.name = "CapacityExceededError";
    this.limit = limit;
  }
}

/** Thrown by `broadcast` when the encoded proposal exceeds `maxMessageBytes`. */
export class MessageTooLargeError extends Error {
  readonly limit: number;

  constructor(limit: number) {
    super(`broadcast rejected: encoded message exceeds the ${limit}-byte limit`);
    this.name = "MessageTooLargeError";
    this.limit = limit;
  }
}

/** Internal control-flow signal: wire input is malformed and must be ignored. */
class RejectMessage extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.name = "RejectMessage";
    this.reason = reason;
  }
}

export interface KernelConfig {
  /** Protocol-state slots per member. Default 64. */
  readonly maxActiveInstances?: number;
  /** Hard cap on the encoded size of any message, in UTF-8 bytes. Default 8192. */
  readonly maxMessageBytes?: number;
  /** Entries in the not-yet-admitted evidence cache. Default 256. */
  readonly maxPendingEntries?: number;
}

export interface ResolvedConfig {
  readonly maxActiveInstances: number;
  readonly maxMessageBytes: number;
  readonly maxPendingEntries: number;
}

export interface Metrics {
  readonly messagesAccepted: number;
  readonly invalidMessages: number;
  readonly duplicateContributions: number;
  readonly conflictingContributions: number;
  readonly equivocations: number;
  readonly capacityRejections: number;
  readonly oversizeRejections: number;
  readonly pendingEvictions: number;
  readonly deliveries: number;
  readonly deliverErrors: number;
}

export interface InstanceSummary {
  readonly id: InstanceId;
  readonly source: MemberId;
  readonly seq: number;
  readonly proposalValueId: string | null;
  readonly relayed: string | null;
  readonly readied: string | null;
  readonly relayCounts: Readonly<Record<string, number>>;
  readonly readyCounts: Readonly<Record<string, number>>;
}

export interface ValueTally {
  readonly valueId: string;
  readonly relaySenders: readonly MemberId[];
  readonly readySenders: readonly MemberId[];
}

type ContributionKind = "relay" | "ready";

/** Shared evidence for one instance, held either as protocol state or pending. */
interface Evidence {
  readonly ref: InstanceRef;
  readonly id: InstanceId;
  proposalValueId: string | null;
  readonly values: Map<string, unknown>;
  readonly relaySenders: Map<string, Set<MemberId>>;
  readonly readySenders: Map<string, Set<MemberId>>;
  readonly relayBy: Map<MemberId, string>;
  readonly readyBy: Map<MemberId, string>;
}

interface InstanceState extends Evidence {
  relayedValueId: string | null;
  readiedValueId: string | null;
}

interface PendingEntry {
  readonly key: string;
  readonly id: InstanceId;
  readonly ref: InstanceRef;
  readonly sender: MemberId;
  readonly kind: "proposal" | ContributionKind;
  readonly valueId: string;
  readonly value: unknown;
  readonly order: number;
}

type Parsed =
  | {
      readonly kind: "proposal";
      readonly sender: MemberId;
      readonly ref: InstanceRef;
      readonly valueId: string;
      readonly value: unknown;
    }
  | {
      readonly kind: "relay";
      readonly sender: MemberId;
      readonly ref: InstanceRef;
      readonly valueId: string;
      readonly value: unknown;
    }
  | {
      readonly kind: "ready";
      readonly sender: MemberId;
      readonly ref: InstanceRef;
      readonly valueId: string;
      readonly value: unknown;
    };

const BASE_MESSAGE_BYTES = 256;

const DEFAULTS: ResolvedConfig = {
  maxActiveInstances: 64,
  maxMessageBytes: 8192,
  maxPendingEntries: 256,
};

function resolveConfig(config: KernelConfig | undefined): ResolvedConfig {
  const merged: ResolvedConfig = {
    maxActiveInstances: config?.maxActiveInstances ?? DEFAULTS.maxActiveInstances,
    maxMessageBytes: config?.maxMessageBytes ?? DEFAULTS.maxMessageBytes,
    maxPendingEntries: config?.maxPendingEntries ?? DEFAULTS.maxPendingEntries,
  };
  for (const [name, value] of Object.entries(merged)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new RangeError(`kernel config ${name} must be a positive integer, got ${String(value)}`);
    }
  }
  if (merged.maxMessageBytes < BASE_MESSAGE_BYTES + 64) {
    throw new RangeError("maxMessageBytes is too small to carry a protocol message");
  }
  return merged;
}

function messageBytes(ref: InstanceRef, canonical?: string): number {
  // Every message carries the instance ref; proposal/relay/ready also carry
  // the payload, and ready carries the 64-hex value id plus framing. Charging
  // all kinds the same way keeps an accepted payload valid for every step.
  return BASE_MESSAGE_BYTES + 128 + utf8Bytes(ref.source) + utf8Bytes(canonical ?? "");
}

function emptyEvidence(ref: InstanceRef): Evidence {
  return {
    ref,
    id: instanceId(ref),
    proposalValueId: null,
    values: new Map<string, unknown>(),
    relaySenders: new Map<string, Set<MemberId>>(),
    readySenders: new Map<string, Set<MemberId>>(),
    relayBy: new Map<MemberId, string>(),
    readyBy: new Map<MemberId, string>(),
  };
}

function addSender(target: Map<string, Set<MemberId>>, valueId: string, sender: MemberId): void {
  let set = target.get(valueId);
  if (set === undefined) {
    set = new Set<MemberId>();
    target.set(valueId, set);
  }
  set.add(sender);
}

function sizeOf(map: Map<string, Set<MemberId>>, valueId: string): number {
  return map.get(valueId)?.size ?? 0;
}

function strongestValue(map: Map<string, Set<MemberId>>, threshold: number): string | null {
  let best: string | null = null;
  let bestCount = -1;
  for (const [valueId, senders] of map) {
    if (senders.size >= threshold && senders.size > bestCount) {
      best = valueId;
      bestCount = senders.size;
    }
  }
  return best;
}

function maxSize(map: Map<string, Set<MemberId>>): number {
  let max = 0;
  for (const set of map.values()) if (set.size > max) max = set.size;
  return max;
}

function counts(map: Map<string, Set<MemberId>>): Record<string, number> {
  const result: Record<string, number> = {};
  for (const [valueId, senders] of map) result[valueId] = senders.size;
  return result;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

/**
 * Per-source record of completed instances, compressed into seq ranges.
 * Late duplicates of an already-delivered instance must never start a second
 * round, however long the transport takes. Ranges merge on insertion, so an
 * honest source costs O(1) memory per run.
 */
class DeliveryLedger {
  readonly #ranges = new Map<MemberId, Array<[number, number]>>();

  has(ref: InstanceRef): boolean {
    const ranges = this.#ranges.get(ref.source);
    if (ranges === undefined) return false;
    return ranges.some(([low, high]) => ref.seq >= low && ref.seq <= high);
  }

  add(ref: InstanceRef): void {
    const ranges = this.#ranges.get(ref.source) ?? [];
    let low = ref.seq;
    let high = ref.seq;
    const kept: Array<[number, number]> = [];
    for (const [a, b] of ranges) {
      if (b + 1 < low || a - 1 > high) {
        kept.push([a, b]);
        continue;
      }
      low = Math.min(low, a);
      high = Math.max(high, b);
    }
    kept.push([low, high]);
    kept.sort((x, y) => x[0] - y[0]);
    this.#ranges.set(ref.source, kept);
  }
}

/**
 * Bounded evidence cache for instances that are not admitted yet.
 *
 * One entry per (instance, sender, kind, valueId). Eviction is per sender: a
 * member's quota only ever evicts that member's own oldest entry, and global
 * pressure evicts from the sender holding the largest pile. A flooding member
 * therefore cannot displace another member's early evidence, which is what an
 * admitted instance may still depend on.
 */
class PendingEvidence {
  readonly #entries = new Map<string, PendingEntry>();
  readonly #bySender = new Map<MemberId, string[]>();
  readonly #byInstance = new Map<InstanceId, Set<string>>();
  readonly #quota: number;
  readonly #limit: number;
  #order = 0;
  #evictions = 0;

  constructor(limit: number, members: number) {
    this.#limit = limit;
    this.#quota = Math.max(4, Math.floor(limit / Math.max(4, members)));
  }

  get size(): number {
    return this.#entries.size;
  }

  get evictions(): number {
    return this.#evictions;
  }

  static key(id: InstanceId, sender: MemberId, kind: string, valueId: string): string {
    return `${id}\u0001${sender}\u0001${kind}\u0001${valueId}`;
  }

  /**
   * Store one contribution. `added` is false for duplicates and for a second,
   * different contribution of the same kind from the same sender (one member
   * contributes at most once per kind, whatever the value). `equivocation`
   * flags a second, different proposal from the same source.
   */
  add(entry: Omit<PendingEntry, "key" | "order">): {
    added: boolean;
    duplicate: boolean;
    equivocation: boolean;
    conflict: boolean;
  } {
    const key = PendingEvidence.key(entry.id, entry.sender, entry.kind, entry.valueId);
    if (this.#entries.has(key)) {
      return { added: false, duplicate: true, equivocation: false, conflict: false };
    }
    if (entry.kind === "proposal") {
      const existing = this.proposalValueId(entry.id);
      if (existing !== null) {
        return {
          added: false,
          duplicate: existing === entry.valueId,
          equivocation: existing !== entry.valueId,
          conflict: false,
        };
      }
    } else {
      for (const other of this.entriesFor(entry.id)) {
        if (other.sender !== entry.sender || other.kind !== entry.kind) continue;
        return {
          added: false,
          duplicate: other.valueId === entry.valueId,
          equivocation: false,
          conflict: other.valueId !== entry.valueId,
        };
      }
    }

    const pile = this.#bySender.get(entry.sender) ?? [];
    while (pile.length >= this.#quota) this.#evict(pile[0]);
    while (this.#entries.size >= this.#limit) this.#evictLargest();
    if (this.#entries.size >= this.#limit) {
      return { added: false, duplicate: false, equivocation: false, conflict: false };
    }

    const stored: PendingEntry = { ...entry, key, order: (this.#order += 1) };
    this.#entries.set(key, stored);
    (this.#bySender.get(entry.sender) ?? this.#record(entry.sender, [])).push(key);
    let set = this.#byInstance.get(entry.id);
    if (set === undefined) {
      set = new Set<string>();
      this.#byInstance.set(entry.id, set);
    }
    set.add(key);
    return { added: true, duplicate: false, equivocation: false, conflict: false };
  }

  entriesFor(id: InstanceId): PendingEntry[] {
    const keys = this.#byInstance.get(id);
    if (keys === undefined) return [];
    const entries: PendingEntry[] = [];
    for (const key of keys) {
      const entry = this.#entries.get(key);
      if (entry !== undefined) entries.push(entry);
    }
    return entries.sort((a, b) => a.order - b.order);
  }

  instanceIds(): InstanceId[] {
    return [...this.#byInstance.keys()];
  }

  proposalValueId(id: InstanceId): string | null {
    const keys = this.#byInstance.get(id);
    if (keys === undefined) return null;
    for (const key of keys) {
      const entry = this.#entries.get(key);
      if (entry !== undefined && entry.kind === "proposal") return entry.valueId;
    }
    return null;
  }

  distinctSenders(id: InstanceId, kind: ContributionKind, valueId: string): Set<MemberId> {
    const senders = new Set<MemberId>();
    for (const entry of this.entriesFor(id)) {
      if (entry.kind === kind && entry.valueId === valueId) senders.add(entry.sender);
    }
    return senders;
  }

  strongestRelayValue(id: InstanceId): { valueId: string; senders: Set<MemberId> } | null {
    return this.#strongest(id, "relay");
  }

  strongestReadyValue(id: InstanceId): { valueId: string; senders: Set<MemberId> } | null {
    return this.#strongest(id, "ready");
  }

  removeInstance(id: InstanceId): void {
    const keys = this.#byInstance.get(id);
    if (keys === undefined) return;
    for (const key of [...keys]) this.#evict(key);
    this.#byInstance.delete(id);
  }

  #strongest(id: InstanceId, kind: ContributionKind): { valueId: string; senders: Set<MemberId> } | null {
    let best: { valueId: string; senders: Set<MemberId> } | null = null;
    const valueIds = new Set<string>();
    for (const entry of this.entriesFor(id)) {
      if (entry.kind === kind) valueIds.add(entry.valueId);
    }
    for (const valueId of valueIds) {
      const senders = this.distinctSenders(id, kind, valueId);
      if (best === null || senders.size > best.senders.size) {
        best = { valueId, senders };
      }
    }
    return best;
  }

  #record(sender: MemberId, keys: string[]): string[] {
    this.#bySender.set(sender, keys);
    return keys;
  }

  #evictLargest(): void {
    let victim: MemberId | null = null;
    let victimSize = 0;
    for (const [sender, keys] of this.#bySender) {
      if (keys.length > victimSize) {
        victim = sender;
        victimSize = keys.length;
      }
    }
    if (victim === null) return;
    const keys = this.#bySender.get(victim);
    if (keys !== undefined && keys.length > 0) this.#evict(keys[0]);
  }

  #evict(key: string): void {
    const entry = this.#entries.get(key);
    if (entry === undefined) return;
    this.#entries.delete(key);
    this.#evictions += 1;
    const pile = this.#bySender.get(entry.sender);
    if (pile !== undefined) {
      const at = pile.indexOf(key);
      if (at >= 0) pile.splice(at, 1);
      if (pile.length === 0) this.#bySender.delete(entry.sender);
    }
    const ids = this.#byInstance.get(entry.id);
    if (ids !== undefined) {
      ids.delete(key);
      if (ids.size === 0) this.#byInstance.delete(entry.id);
    }
  }
}

export class BroadcastNode {
  readonly self: MemberId;
  readonly members: readonly MemberId[];
  readonly faultTolerance: number;
  readonly quorums: Readonly<{ relay: number; readyAmplify: number; readyDeliver: number }>;
  readonly config: ResolvedConfig;

  readonly #transport: Transport;
  readonly #deliver: Deliverer;
  readonly #instances = new Map<InstanceId, InstanceState>();
  readonly #leader = new DeliveryLedger();
  readonly #pending: PendingEvidence;
  readonly #counters = {
    messagesAccepted: 0,
    invalidMessages: 0,
    duplicateContributions: 0,
    conflictingContributions: 0,
    equivocations: 0,
    capacityRejections: 0,
    oversizeRejections: 0,
    deliveries: 0,
    deliverErrors: 0,
  };
  #nextSeq = 0;
  #admitting = false;
  #draining = false;
  readonly #inbox: Message[] = [];
  #closed = false;

  constructor(options: BroadcastNodeOptions) {
    assertMemberId(options.self);
    const members = [...options.members];
    if (members.length !== new Set(members).size) {
      throw new TypeError("member list contains duplicates");
    }
    for (const member of members) assertMemberId(member);
    if (!members.includes(options.self)) {
      throw new TypeError(`self ${options.self} is not in the member list`);
    }
    const n = members.length;
    if (n < 4 || (n - 1) % 3 !== 0) {
      throw new RangeError(`member count must be 3f+1 with f >= 1, got ${n}`);
    }
    const f = (n - 1) / 3;
    this.self = options.self;
    this.members = members;
    this.faultTolerance = f;
    this.quorums = { relay: 2 * f + 1, readyAmplify: f + 1, readyDeliver: 2 * f + 1 };
    this.config = resolveConfig(options.config);
    this.#transport = options.transport;
    this.#deliver = options.deliver;
    this.#pending = new PendingEvidence(this.config.maxPendingEntries, n);
    this.#transport.onMessage((message) => this.receive(message));
  }

  // -------------------------------------------------------------- public API

  /**
   * Register a new instance owned by this member and broadcast its proposal.
   * All validation happens before any state is created, so a rejected broadcast
   * leaves the member exactly as it was (and does not consume its sequence).
   */
  broadcast(value: unknown): InstanceId {
    this.#assertOpen();
    const ref: InstanceRef = { source: this.self, seq: this.#nextSeq };
    let canonical: string;
    try {
      canonical = canonicalEncode(value, this.config.maxMessageBytes);
    } catch (error) {
      if (error instanceof ValueTooLargeError) throw new MessageTooLargeError(this.config.maxMessageBytes);
      throw error;
    }
    if (messageBytes(ref, canonical) > this.config.maxMessageBytes) {
      throw new MessageTooLargeError(this.config.maxMessageBytes);
    }
    if (this.#instances.size >= this.config.maxActiveInstances) {
      throw new CapacityExceededError(this.config.maxActiveInstances);
    }

    this.#nextSeq += 1;
    const state = this.#createInstance(ref);
    state.proposalValueId = valueIdFor(ref, canonical);
    state.values.set(state.proposalValueId, clone(value));

    this.#transport.broadcast({ type: "proposal", payload: { ref, value: clone(value) } });
    // The source relays its own proposal and counts itself as a relay sender.
    this.#sendRelay(state, state.proposalValueId);
    return state.id;
  }

  /**
   * Transport entry point; also safe to call directly with a synthetic message.
   *
   * Handlers are called from inside `receive`, and a transport is allowed to
   * deliver synchronously, so this method is re-entrant: an inbound message
   * that arrives while we are already processing is queued and handled after
   * the current one finishes, never nested. That keeps every protocol decision
   * observing the same coherent state, whatever the transport does.
   */
  receive(message: Message): void {
    if (this.#closed) return;
    this.#inbox.push(message);
    if (this.#draining) return;
    this.#draining = true;
    try {
      while (this.#inbox.length > 0) {
        const next = this.#inbox.shift() as Message;
        this.#handle(next);
      }
    } finally {
      this.#draining = false;
    }
  }

  #handle(message: Message): void {
    if (this.#closed) return;
    let parsed: Parsed;
    try {
      parsed = this.#parse(message);
    } catch (error) {
      if (error instanceof ValueTooLargeError) this.#counters.oversizeRejections += 1;
      if (
        error instanceof RejectMessage ||
        error instanceof UnsupportedValueError ||
        error instanceof ValueTooLargeError
      ) {
        this.#counters.invalidMessages += 1;
        return;
      }
      throw error;
    }
    this.#counters.messagesAccepted += 1;
    if (parsed.kind === "proposal") this.#onProposal(parsed);
    else if (parsed.kind === "relay") this.#onRelay(parsed);
    else this.#onReady(parsed);
  }

  /** Stop processing and refuse to send. */
  close(): void {
    this.#closed = true;
  }

  hasDelivered(id: InstanceId): boolean {
    const at = id.lastIndexOf("@");
    if (at <= 0) return false;
    const seq = Number(id.slice(at + 1));
    if (!Number.isSafeInteger(seq) || seq < 0) return false;
    return this.#leader.has({ source: id.slice(0, at), seq });
  }

  get activeInstanceCount(): number {
    return this.#instances.size;
  }

  get pendingInstanceCount(): number {
    return this.#pending.instanceIds().length;
  }

  get pendingEntryCount(): number {
    return this.#pending.size;
  }

  get metrics(): Metrics {
    return { ...this.#counters, pendingEvictions: this.#pending.evictions };
  }

  /** Read-only protocol state, for tests and operators. */
  inspect(): readonly InstanceSummary[] {
    return [...this.#instances.values()].map((state) => ({
      id: state.id,
      source: state.ref.source,
      seq: state.ref.seq,
      proposalValueId: state.proposalValueId,
      relayed: state.relayedValueId,
      readied: state.readiedValueId,
      relayCounts: counts(state.relaySenders),
      readyCounts: counts(state.readySenders),
    }));
  }

  inspectInstance(id: InstanceId): InstanceSummary | undefined {
    return this.inspect().find((summary) => summary.id === id);
  }

  /** Distinct-sender evidence for one instance, admitted or pending. */
  evidence(id: InstanceId): readonly ValueTally[] {
    const state = this.#instances.get(id);
    if (state !== undefined) {
      const valueIds = new Set([...state.relaySenders.keys(), ...state.readySenders.keys()]);
      return [...valueIds].map((valueId) => ({
        valueId,
        relaySenders: [...(state.relaySenders.get(valueId) ?? [])],
        readySenders: [...(state.readySenders.get(valueId) ?? [])],
      }));
    }
    const entries = this.#pending.entriesFor(id);
    if (entries.length === 0) return [];
    const valueIds = new Set(entries.map((entry) => entry.valueId));
    return [...valueIds].map((valueId) => ({
      valueId,
      relaySenders: [...this.#pending.distinctSenders(id, "relay", valueId)],
      readySenders: [...this.#pending.distinctSenders(id, "ready", valueId)],
    }));
  }

  // -------------------------------------------------------------- validation

  #assertOpen(): void {
    if (this.#closed) throw new Error("kernel is closed");
  }

  #parse(message: Message): Parsed {
    if (message === null || typeof message !== "object") {
      throw new RejectMessage("message is not an object");
    }
    const type = (message as { type?: unknown }).type;
    const sender = (message as { sender?: unknown }).sender;
    if (typeof sender !== "string" || !this.members.includes(sender)) {
      throw new RejectMessage("sender is not a known member");
    }
    if (sender === this.self) {
      throw new RejectMessage("message claims to come from this member");
    }
    if (type !== "proposal" && type !== "relay" && type !== "ready") {
      throw new RejectMessage(`unknown message type ${String(type)}`);
    }
    const payload = (message as { payload?: unknown }).payload;
    if (payload === null || typeof payload !== "object") {
      throw new RejectMessage("payload is not an object");
    }
    const ref = (payload as { ref?: unknown }).ref;
    if (!isInstanceRef(ref)) throw new RejectMessage("malformed instance reference");
    if (!this.members.includes(ref.source)) {
      throw new RejectMessage("instance source is not a known member");
    }

    if (type === "ready") {
      const ready = payload as Partial<ReadyPayload>;
      const valueId = ready.valueId;
      if (!isValueId(valueId)) throw new RejectMessage("malformed value id");
      const canonical = canonicalEncode(ready.value, this.config.maxMessageBytes);
      if (valueIdFor(ref, canonical) !== valueId) {
        // The attached payload must be exactly what the readiness names;
        // otherwise it is evidence for nothing and must not be stored.
        throw new RejectMessage("ready payload does not match its value id");
      }
      this.#assertWithinSize(ref, canonical);
      return { kind: "ready", sender, ref, valueId, value: ready.value };
    }

    const value = (payload as Partial<RelayPayload>).value;
    const canonical = canonicalEncode(value, this.config.maxMessageBytes);
    if (type === "proposal" && sender !== ref.source) {
      throw new RejectMessage("non-source proposal");
    }
    this.#assertWithinSize(ref, canonical);
    const valueId = valueIdFor(ref, canonical);
    return type === "proposal"
      ? { kind: "proposal", sender, ref, valueId, value }
      : { kind: "relay", sender, ref, valueId, value };
  }

  #assertWithinSize(ref: InstanceRef, canonical?: string): void {
    const bytes = messageBytes(ref, canonical);
    if (bytes > this.config.maxMessageBytes) {
      this.#counters.oversizeRejections += 1;
      throw new RejectMessage(`message of ${bytes} bytes exceeds the limit`);
    }
  }

  // ---------------------------------------------------------------- handlers

  #onProposal(parsed: Extract<Parsed, { kind: "proposal" }>): void {
    const { ref, valueId, value } = parsed;
    if (this.#leader.has(ref)) return;
    const id = instanceId(ref);

    const active = this.#instances.get(id);
    if (active !== undefined) {
      this.#acceptProposal(active, valueId, value);
      return;
    }

    const result = this.#pending.add({
      id,
      ref,
      sender: parsed.sender,
      kind: "proposal",
      valueId,
      value: clone(value),
    });
    this.#notePendingResult(result);
    this.#tryAdmitPending();
  }

  #onRelay(parsed: Extract<Parsed, { kind: "relay" }>): void {
    const { ref, sender, valueId, value } = parsed;
    if (this.#leader.has(ref)) return;
    const id = instanceId(ref);

    const active = this.#instances.get(id);
    if (active !== undefined) {
      if (this.#recordRelay(active, sender, valueId, value)) this.#evaluate(active, valueId);
      return;
    }

    const result = this.#pending.add({
      id,
      ref,
      sender,
      kind: "relay",
      valueId,
      value: clone(value),
    });
    this.#notePendingResult(result);
    this.#tryAdmitPending();
  }

  #onReady(parsed: Extract<Parsed, { kind: "ready" }>): void {
    const { ref, sender, valueId, value } = parsed;
    if (this.#leader.has(ref)) return;
    const id = instanceId(ref);

    const active = this.#instances.get(id);
    if (active !== undefined) {
      if (this.#recordReady(active, sender, valueId, value)) this.#evaluate(active, valueId);
      return;
    }

    const result = this.#pending.add({
      id,
      ref,
      sender,
      kind: "ready",
      valueId,
      value: clone(value),
    });
    this.#notePendingResult(result);
    this.#tryAdmitPending();
  }

  #notePendingResult(result: {
    added: boolean;
    duplicate: boolean;
    equivocation: boolean;
    conflict: boolean;
  }): void {
    if (result.added) return;
    if (result.equivocation) this.#counters.equivocations += 1;
    if (result.conflict) this.#counters.conflictingContributions += 1;
    if (result.duplicate || result.conflict) this.#counters.duplicateContributions += 1;
  }

  /** Returns true when the contribution was fresh. */
  #recordRelay(evidence: Evidence, sender: MemberId, valueId: string, value: unknown): boolean {
    const prior = evidence.relayBy.get(sender);
    if (prior !== undefined) {
      this.#counters.duplicateContributions += 1;
      if (prior !== valueId) this.#counters.conflictingContributions += 1;
      return false;
    }
    evidence.relayBy.set(sender, valueId);
    if (!evidence.values.has(valueId)) evidence.values.set(valueId, clone(value));
    addSender(evidence.relaySenders, valueId, sender);
    return true;
  }

  /** Returns true when the contribution was fresh. */
  #recordReady(evidence: Evidence, sender: MemberId, valueId: string, value: unknown): boolean {
    const prior = evidence.readyBy.get(sender);
    if (prior !== undefined) {
      this.#counters.duplicateContributions += 1;
      if (prior !== valueId) this.#counters.conflictingContributions += 1;
      return false;
    }
    evidence.readyBy.set(sender, valueId);
    if (!evidence.values.has(valueId)) evidence.values.set(valueId, clone(value));
    addSender(evidence.readySenders, valueId, sender);
    return true;
  }

  #acceptProposal(state: InstanceState, valueId: string, value: unknown): void {
    if (state.proposalValueId !== null) {
      if (state.proposalValueId !== valueId) this.#counters.equivocations += 1;
      return;
    }
    state.proposalValueId = valueId;
    if (!state.values.has(valueId)) state.values.set(valueId, clone(value));
    if (state.relayedValueId === null) this.#sendRelay(state, valueId);
  }

  #evaluate(state: InstanceState, valueId: string): void {
    this.#maybeReady(state, valueId);
    this.#maybeDeliver(state, valueId);
  }

  #maybeReady(state: InstanceState, valueId: string): void {
    if (state.readiedValueId !== null) return;
    const ready = sizeOf(state.readySenders, valueId);
    const relay = sizeOf(state.relaySenders, valueId);
    if (ready >= this.quorums.readyAmplify || relay >= this.quorums.relay) {
      this.#sendReady(state, valueId);
    }
  }

  #sendRelay(state: InstanceState, valueId: string): void {
    if (state.relayedValueId !== null) return;
    if (this.#leader.has(state.ref)) return;
    const value = state.values.get(valueId);
    if (value === undefined) return;
    state.relayedValueId = valueId;
    state.relayBy.set(this.self, valueId);
    addSender(state.relaySenders, valueId, this.self);
    this.#transport.broadcast({ type: "relay", payload: { ref: state.ref, value: clone(value) } });
    this.#evaluate(state, valueId);
  }

  #sendReady(state: InstanceState, valueId: string): void {
    if (state.readiedValueId !== null) return;
    if (this.#leader.has(state.ref)) return;
    const value = state.values.get(valueId);
    if (value === undefined) return;
    state.readiedValueId = valueId;
    state.readyBy.set(this.self, valueId);
    addSender(state.readySenders, valueId, this.self);
    this.#transport.broadcast({
      type: "ready",
      payload: { ref: state.ref, valueId, value: clone(value) },
    });
    this.#evaluate(state, valueId);
  }

  #maybeDeliver(state: InstanceState, valueId: string): void {
    if (this.#leader.has(state.ref)) return;
    if (sizeOf(state.readySenders, valueId) < this.quorums.readyDeliver) return;
    if (!state.values.has(valueId)) return;

    const value = state.values.get(valueId);
    this.#leader.add(state.ref);
    this.#counters.deliveries += 1;
    this.#instances.delete(state.id);
    this.#pending.removeInstance(state.id);
    try {
      this.#deliver(state.id, clone(value));
    } catch {
      this.#counters.deliverErrors += 1;
    }
    this.#tryAdmitPending();
  }

  // ------------------------------------------------------- admission / bounds

  #createInstance(ref: InstanceRef): InstanceState {
    const state: InstanceState = {
      ...emptyEvidence(ref),
      relayedValueId: null,
      readiedValueId: null,
    };
    this.#instances.set(state.id, state);
    return state;
  }

  /** Is the cached evidence for `id` strong enough to deserve a state slot? */
  #pendingAdmissible(id: InstanceId): boolean {
    if (this.#pending.proposalValueId(id) !== null) return true;
    for (const valueId of new Set(this.#pending.entriesFor(id).map((entry) => entry.valueId))) {
      if (this.#pending.distinctSenders(id, "relay", valueId).size >= this.quorums.relay) return true;
      if (this.#pending.distinctSenders(id, "ready", valueId).size >= this.quorums.readyAmplify) return true;
    }
    return false;
  }

  #tryAdmitPending(): void {
    if (this.#admitting) return;
    this.#admitting = true;
    try {
      for (;;) {
        if (this.#instances.size >= this.config.maxActiveInstances) return;
        let best: InstanceId | null = null;
        let bestScore = -1;
        for (const id of this.#pending.instanceIds()) {
          if (this.#instances.has(id) || !this.#pendingAdmissible(id)) continue;
          const score = this.#pendingScore(id);
          if (score > bestScore) {
            best = id;
            bestScore = score;
          }
        }
        if (best === null) return;
        // Every admission either keeps one pending instance resident as active
        // state or completes it; either way one pending id disappears, so this
        // loop always makes progress.
        this.#admit(best);
      }
    } finally {
      this.#admitting = false;
    }
  }

  #pendingScore(id: InstanceId): number {
    const proposal = this.#pending.proposalValueId(id);
    const relay = this.#pending.strongestRelayValue(id);
    const ready = this.#pending.strongestReadyValue(id);
    return (
      (proposal !== null ? 1_000_000 : 0) +
      (relay?.senders.size ?? 0) * 1_000 +
      (ready?.senders.size ?? 0)
    );
  }

  /**
   * Promote cached evidence into protocol state, replaying it in arrival order
   * so per-sender de-duplication behaves exactly as if the messages had arrived
   * after registration. Returns the active state, or undefined if no slot.
   */
  #admit(id: InstanceId): InstanceState | undefined {
    const existing = this.#instances.get(id);
    if (existing !== undefined) return existing;
    if (this.#instances.size >= this.config.maxActiveInstances) return undefined;
    const entries = this.#pending.entriesFor(id);
    if (entries.length === 0) return undefined;

    const ref = entries[0].ref;
    this.#pending.removeInstance(id);
    const state = this.#createInstance(ref);
    state.relayedValueId = null;
    state.readiedValueId = null;

    for (const entry of entries) {
      if (entry.kind === "proposal") {
        if (state.proposalValueId === null) {
          state.proposalValueId = entry.valueId;
          if (!state.values.has(entry.valueId)) state.values.set(entry.valueId, clone(entry.value));
        } else if (state.proposalValueId !== entry.valueId) {
          this.#counters.equivocations += 1;
        }
        continue;
      }
      if (entry.kind === "relay") {
        this.#recordRelay(state, entry.sender, entry.valueId, entry.value);
        continue;
      }
      this.#recordReady(state, entry.sender, entry.valueId, entry.value);
    }

    // Act on the replayed evidence. Only a proposal makes us relay; readiness
    // may be sent for a value supported by a relay quorum even without it.
    if (state.proposalValueId !== null && state.relayedValueId === null) {
      this.#sendRelay(state, state.proposalValueId);
    }
    const readyCandidate =
      strongestValue(state.readySenders, this.quorums.readyAmplify) ??
      strongestValue(state.relaySenders, this.quorums.relay);
    if (state.readiedValueId === null && readyCandidate !== null) {
      this.#sendReady(state, readyCandidate);
    }
    for (const valueId of new Set([...state.readySenders.keys(), ...state.relaySenders.keys()])) {
      this.#maybeDeliver(state, valueId);
    }
    return this.#instances.get(id);
  }
}
