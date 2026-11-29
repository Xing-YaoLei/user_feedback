import {
  DuplicateMessageError,
  InvalidMessageError,
  InvalidRuleError,
  InvariantError,
  KernelError,
  LimitExceededError,
} from "./errors.ts";
import { compareCandidates, insertBySeq, sortChannels } from "./order.ts";
import type {
  AdapterContext,
  CandidateOrderKey,
  ChannelName,
  Composition,
  CompositionId,
  CompositionMember,
  CompositionOccupancy,
  CorrelationKey,
  DispatchAdapter,
  DispatchFailure,
  DispatchRecord,
  DispatchStatus,
  KernelEvent,
  KernelOptions,
  JournalEntry,
  Limits,
  Message,
  MessageId,
  MessageInput,
  MessageOccupancy,
  ReserveBasis,
  ReturnBasis,
  ReturnedMember,
  ReturnReason,
  RevocationResult,
  RuleId,
  RuleReplacement,
  RuleSnapshot,
  RuleSpec,
  SelectionBasis,
  StateSnapshot,
  TraceEntry,
  UsageSnapshot,
} from "./types.ts";

const DEFAULT_TRACE_RETENTION = 10_000;

interface ActiveRule {
  readonly snapshot: RuleSnapshot;
  readonly channels: readonly ChannelName[];
  readonly requirements: Readonly<Record<ChannelName, number>>;
  readonly accept?: (message: Message) => boolean;
}

interface InternalComposition {
  readonly id: CompositionId;
  readonly ruleId: RuleId;
  readonly revision: number;
  readonly correlationKey: CorrelationKey;
  readonly composition: Composition;
  readonly members: readonly Message[];
  status: DispatchStatus;
}

interface OutgoingSlot {
  readonly message: Message;
  state: "queued" | "reserved" | "executing";
  compositionId?: CompositionId;
}

interface Candidate {
  readonly rule: ActiveRule;
  readonly correlationKey: CorrelationKey;
  readonly members: readonly CompositionMember[];
  readonly considered: Readonly<Record<ChannelName, readonly MessageId[]>>;
  readonly filteredOut: Readonly<Record<ChannelName, readonly MessageId[]>>;
  readonly chosen: Readonly<Record<ChannelName, readonly MessageId[]>>;
  readonly orderKey: CandidateOrderKey;
}

type QueueIndex = Map<CorrelationKey, Map<ChannelName, Message[]>>;

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

type ErrorFactory = (message: string) => KernelError;

function invalidRule(message: string): KernelError {
  return new InvalidRuleError(message);
}

function invalidMessage(message: string): KernelError {
  return new InvalidMessageError(message);
}

function invalidArgument(message: string): KernelError {
  return new KernelError("invalid-argument", message);
}

function toJournalInput(message: Message): MessageInput {
  return {
    id: message.id,
    correlationKey: message.correlationKey,
    channel: message.channel,
    payload: message.payload,
  };
}

function requireText(
  value: unknown,
  what: string,
  make: ErrorFactory = invalidArgument,
): string {
  if (typeof value !== "string" || value.length === 0) {
    throw make(`${what} must be a non-empty string`);
  }
  return value;
}

/**
 * A single-threaded rendezvous rule kernel.
 *
 * Threading model: every mutator is synchronous and commits before it notifies.
 * Selection, atomic reservation, return and rule mutation therefore never
 * interleave. Dispatch is the only asynchronous boundary: a reservation is
 * queued for start on the microtask queue (or behind `beforeStart`), and while
 * it waits a revocation may still return it whole. Once start commits, the
 * messages are spent and a revocation only lets the work drain.
 */
export class RendezvousKernel<TResult = unknown> {
  private readonly limits: Limits;
  private readonly adapter: DispatchAdapter<TResult>;
  private readonly traceRetention: number;
  private readonly notify?: (event: KernelEvent) => void;
  private readonly beforeStart?: (record: DispatchRecord) => void | Promise<void>;
  private readonly journalSink?: (entry: JournalEntry) => void;

  /** Global, never-reused registration clock for both messages and rules. */
  private seqClock = 0;
  private compositionCounter = 0;
  private decisionClock = 0;

  private readonly rules = new Map<RuleId, ActiveRule>();
  /** Highest revision ever issued per rule id, so stale handles are detectable. */
  private readonly lastRevision = new Map<RuleId, number>();

  private readonly queues: QueueIndex = new Map();
  /** Everything registered and not yet consumed: queued, reserved, executing. */
  private readonly outstanding = new Map<MessageId, OutgoingSlot>();
  /** Every id ever registered, so duplicate ids are always rejected. */
  private readonly knownIds = new Set<MessageId>();

  private readonly compositions = new Map<CompositionId, InternalComposition>();
  /**
   * Signatures of candidates already reported as blocked by the composition
   * cap. Cleared whenever a live dispatch exits, because only then can the
   * blocked candidate get a slot.
   */
  private readonly blockedSignatures = new Set<string>();
  /** Reserved compositions awaiting their dispatch turn. */
  private readonly startable = new Set<CompositionId>();
  /** Reserved compositions whose start barrier is pending. */
  private readonly startingIds = new Set<CompositionId>();
  /** Dispatch starts waiting on `beforeStart`; they keep the kernel busy. */
  private startsInFlight = 0;

  private trace: TraceEntry[] = [];
  private traceDropped = 0;

  private readonly notificationErrorsList: unknown[] = [];
  private readonly notificationQueue: KernelEvent[] = [];
  private notifying = false;
  private deferredPump = false;

  private pumping = false;
  private pumpRequested = false;
  private startScheduled = false;

  private readonly idleWaiters: Array<() => void> = [];

  constructor(options: KernelOptions<TResult>) {
    if (!options || typeof options !== "object") {
      throw new KernelError("invalid-options", "options are required");
    }
    const { limits } = options;
    if (!limits || typeof limits !== "object") {
      throw new KernelError("invalid-options", "limits are required");
    }
    if (!Number.isInteger(limits.maxMessages) || limits.maxMessages < 0) {
      throw new KernelError(
        "invalid-options",
        "limits.maxMessages must be a non-negative integer",
      );
    }
    if (
      !Number.isInteger(limits.maxCompositions) ||
      limits.maxCompositions < 0
    ) {
      throw new KernelError(
        "invalid-options",
        "limits.maxCompositions must be a non-negative integer",
      );
    }
    if (typeof options.adapter !== "function") {
      throw new KernelError("invalid-options", "adapter must be a function");
    }
    if (options.notify !== undefined && typeof options.notify !== "function") {
      throw new KernelError("invalid-options", "notify must be a function");
    }
    if (
      options.beforeStart !== undefined &&
      typeof options.beforeStart !== "function"
    ) {
      throw new KernelError("invalid-options", "beforeStart must be a function");
    }
    if (options.journal !== undefined && typeof options.journal !== "function") {
      throw new KernelError("invalid-options", "journal must be a function");
    }
    const retention = options.traceRetention ?? DEFAULT_TRACE_RETENTION;
    if (!Number.isInteger(retention) || retention < 1) {
      throw new KernelError(
        "invalid-options",
        "traceRetention must be a positive integer",
      );
    }

    this.limits = Object.freeze({
      maxMessages: limits.maxMessages,
      maxCompositions: limits.maxCompositions,
    });
    this.adapter = options.adapter;
    this.traceRetention = retention;
    this.notify = options.notify;
    this.beforeStart = options.beforeStart;
    this.journalSink = options.journal;
  }

  // ---------------------------------------------------------------- messages

  addMessage(input: MessageInput): Message {
    this.validateMessageInput(input);
    if (this.knownIds.has(input.id)) {
      throw new DuplicateMessageError(input.id);
    }
    this.assertMessageCapacity(1);
    const message = this.commitMessage(input);
    this.emit({ type: "message-registered", message });
    this.schedulePump();
    return message;
  }

  addMessages(inputs: readonly MessageInput[]): readonly Message[] {
    if (!Array.isArray(inputs)) {
      throw new InvalidMessageError("messages must be an array");
    }
    const seen = new Set<MessageId>();
    for (const input of inputs) {
      this.validateMessageInput(input);
      if (this.knownIds.has(input.id) || seen.has(input.id)) {
        throw new DuplicateMessageError(input.id);
      }
      seen.add(input.id);
    }
    if (inputs.length === 0) return Object.freeze([]);
    this.assertMessageCapacity(inputs.length);

    const messages = inputs.map((input) => this.commitMessage(input));
    this.emit({ type: "messages-registered", messages: Object.freeze(messages) });
    this.schedulePump();
    return Object.freeze(messages);
  }

  private validateMessageInput(input: MessageInput): void {
    if (!input || typeof input !== "object") {
      throw new InvalidMessageError("message input must be an object");
    }
    requireText(input.id, "message id", invalidMessage);
    requireText(input.correlationKey, "correlationKey", invalidMessage);
    requireText(input.channel, "channel", invalidMessage);
  }

  private commitMessage(input: MessageInput): Message {
    const message: Message = Object.freeze({
      id: input.id,
      correlationKey: input.correlationKey,
      channel: input.channel,
      seq: ++this.seqClock,
      payload: input.payload,
    });
    this.knownIds.add(message.id);
    this.outstanding.set(message.id, { message, state: "queued" });
    this.channelQueue(message.correlationKey, message.channel).push(message);
    this.journal({ type: "message", input: toJournalInput(message), seq: message.seq });
    return message;
  }

  private channelQueue(key: CorrelationKey, channel: ChannelName): Message[] {
    let byChannel = this.queues.get(key);
    if (!byChannel) {
      byChannel = new Map();
      this.queues.set(key, byChannel);
    }
    let queue = byChannel.get(channel);
    if (!queue) {
      queue = [];
      byChannel.set(channel, queue);
    }
    return queue;
  }

  private assertMessageCapacity(attempted: number): void {
    const usage = this.outstanding.size;
    if (usage + attempted > this.limits.maxMessages) {
      this.failLimit("messages", usage, attempted);
    }
  }

  // ------------------------------------------------------------------- rules

  /**
   * Register a rule, or replace the existing rule with the same id.
   *
   * A replacement is a new revision. Compositions still reserved under the old
   * revision are returned whole before the new revision selects; work already
   * started drains under the old revision and its completion never touches the
   * new revision's compositions.
   */
  registerRule(spec: RuleSpec): RuleReplacement {
    const normalized = this.normalizeRule(spec);
    const previous = this.rules.get(normalized.id);
    const returned: ReturnBasis[] = [];
    const draining: CompositionId[] = [];
    let previousRevision: number | undefined;

    if (previous) {
      previousRevision = previous.snapshot.revision;
      this.rules.delete(previous.snapshot.id);
      this.retire(previous, "rule-replaced", returned, draining);
    }

    const revision = (this.lastRevision.get(normalized.id) ?? 0) + 1;
    const ruleSeq = ++this.seqClock;
    const snapshot: RuleSnapshot = Object.freeze({
      id: normalized.id,
      revision,
      channels: normalized.channels,
      requirements: normalized.requirements,
      ruleSeq,
    });
    this.rules.set(snapshot.id, {
      snapshot,
      channels: normalized.channels,
      requirements: normalized.requirements,
      accept: normalized.accept,
    });
    this.lastRevision.set(snapshot.id, revision);
    this.journal({
      type: "rule",
      id: snapshot.id,
      revision,
      requirements: snapshot.requirements,
      seq: ruleSeq,
    });

    if (previousRevision === undefined) {
      this.emit({ type: "rule-registered", rule: snapshot });
    } else {
      this.emit({ type: "rule-replaced", rule: snapshot, previousRevision });
      for (const basis of returned) {
        this.recordReturn(basis);
        this.emit({ type: "composition-returned", basis });
      }
    }
    this.schedulePump();

    return Object.freeze({
      rule: snapshot,
      previousRevision,
      returned: Object.freeze(returned),
      draining: Object.freeze(draining),
    });
  }

  private normalizeRule(spec: RuleSpec): {
    id: RuleId;
    channels: readonly ChannelName[];
    requirements: Readonly<Record<ChannelName, number>>;
    accept?: (message: Message) => boolean;
  } {
    if (!spec || typeof spec !== "object") {
      throw new InvalidRuleError("rule spec must be an object");
    }
    const id = requireText(spec.id, "rule id", invalidRule);
    const raw = spec.requirements;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new InvalidRuleError("requirements must be an object");
    }
    const entries = Object.entries(raw);
    if (entries.length === 0) {
      throw new InvalidRuleError("a rule must require at least one channel");
    }
    for (const [channel, count] of entries) {
      requireText(channel, "requirement channel", invalidRule);
      if (!isPositiveInteger(count)) {
        throw new InvalidRuleError(
          `requirement for ${channel} must be a positive integer`,
        );
      }
    }
    if (spec.accept !== undefined && typeof spec.accept !== "function") {
      throw new InvalidRuleError("accept must be a function");
    }
    const channels = sortChannels(entries.map(([channel]) => channel));
    const requirements: Record<ChannelName, number> = {};
    for (const channel of channels) requirements[channel] = raw[channel]!;
    return {
      id,
      channels: Object.freeze(channels),
      requirements: Object.freeze(requirements),
      accept: spec.accept,
    };
  }

  /**
   * Revoke the active revision. `expectedRevision` makes an old handle safe: a
   * stale revision number is refused and the newer revision keeps its work.
   */
  revokeRule(ruleId: RuleId, expectedRevision?: number): RevocationResult {
    requireText(ruleId, "rule id");
    const active = this.rules.get(ruleId);
    if (!active) {
      const known = this.lastRevision.has(ruleId);
      return Object.freeze({
        ruleId,
        revision: this.lastRevision.get(ruleId),
        revoked: false,
        reason: known ? "revision-not-active" : "unknown-rule",
        returned: Object.freeze([]),
        draining: Object.freeze([]),
      });
    }
    if (
      expectedRevision !== undefined &&
      active.snapshot.revision !== expectedRevision
    ) {
      return Object.freeze({
        ruleId,
        revision: active.snapshot.revision,
        revoked: false,
        reason: "revision-not-active",
        returned: Object.freeze([]),
        draining: Object.freeze([]),
      });
    }

    this.rules.delete(ruleId);
    this.journal({
      type: "rule-revoked",
      ruleId,
      revision: active.snapshot.revision,
    });
    const returned: ReturnBasis[] = [];
    const draining: CompositionId[] = [];
    this.retire(active, "rule-revoked", returned, draining);

    this.emit({
      type: "rule-revoked",
      ruleId,
      revision: active.snapshot.revision,
    });
    for (const basis of returned) {
      this.recordReturn(basis);
      this.emit({ type: "composition-returned", basis });
    }
    this.schedulePump();

    return Object.freeze({
      ruleId,
      revision: active.snapshot.revision,
      revoked: true,
      returned: Object.freeze(returned),
      draining: Object.freeze(draining),
    });
  }

  /**
   * Detach one rule revision. Reserved (not yet started) compositions are
   * returned whole; started ones keep running and drain normally. This is the
   * only place a return is decided, so revision identity is the sole filter:
   * a rev2 revocation can never touch rev1 work and vice versa.
   */
  private retire(
    rule: ActiveRule,
    reason: ReturnReason,
    returned: ReturnBasis[],
    draining: CompositionId[],
  ): void {
    const revision = rule.snapshot.revision;
    for (const record of [...this.compositions.values()]) {
      if (record.ruleId !== rule.snapshot.id || record.revision !== revision) {
        continue;
      }
      if (record.status === "reserved") {
        returned.push(this.returnComposition(record, reason));
      } else if (record.status === "started") {
        draining.push(record.id);
      }
    }
  }

  // --------------------------------------------------------------- selection

  private schedulePump(): void {
    if (this.pumping) {
      this.pumpRequested = true;
      return;
    }
    if (this.notifying) {
      this.deferredPump = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.pumpRequested = false;
        this.pumpOnce();
      } while (this.pumpRequested);
    } finally {
      this.pumping = false;
    }
    this.checkIdle();
  }

  /** Force a synchronous selection pass. */
  pump(): void {
    this.schedulePump();
  }

  private pumpOnce(): void {
    for (;;) {
      const candidates = this.collectCandidates();
      if (candidates.length === 0) return;
      candidates.sort((a, b) => compareCandidates(a.orderKey, b.orderKey));
      const allKeys = candidates.map((candidate) => candidate.orderKey);
      const winner = candidates[0]!;

      if (!this.hasCompositionCapacity()) {
        // Head-of-line blocking: the earliest candidate may not be overtaken by
        // newer work while the cap holds. The exit of any live dispatch clears
        // the record and re-runs this pass.
        this.recordBlocked(winner, allKeys);
        return;
      }

      const rivals = allKeys.slice(1);

      // Atomic reservation: either every member is taken in this synchronous
      // turn or nothing changes. That is what stops two competing rules from
      // each taking half of the same message set.
      for (const member of winner.members) {
        const slot = this.outstanding.get(member.message.id);
        if (!slot || slot.state !== "queued") {
          throw new InvariantError(
            `selected message ${member.message.id} is no longer queued`,
          );
        }
      }

      const compositionId = this.nextCompositionId();
      for (const member of winner.members) {
        this.removeFromQueue(member.message);
        const slot = this.outstanding.get(member.message.id)!;
        slot.state = "reserved";
        slot.compositionId = compositionId;
      }

      const basis = this.buildSelectionBasis(
        winner,
        rivals,
        compositionId,
        "formed",
      );
      const composition: Composition = Object.freeze({
        id: compositionId,
        rule: winner.rule.snapshot,
        correlationKey: winner.correlationKey,
        members: Object.freeze([...winner.members]),
        orderKey: winner.orderKey,
      });
      const internal: InternalComposition = {
        id: compositionId,
        ruleId: winner.rule.snapshot.id,
        revision: winner.rule.snapshot.revision,
        correlationKey: winner.correlationKey,
        composition,
        members: winner.members.map((member) => member.message),
        status: "reserved",
      };
      this.compositions.set(compositionId, internal);
      this.startable.add(compositionId);
      this.journal({
        type: "reserved",
        compositionId,
        ruleId: internal.ruleId,
        revision: internal.revision,
        correlationKey: internal.correlationKey,
        memberIds: internal.composition.orderKey.memberIds,
      });

      const reserved: ReserveBasis = Object.freeze({
        kind: "reserved",
        ruleId: winner.rule.snapshot.id,
        revision: winner.rule.snapshot.revision,
        ruleSeq: winner.rule.snapshot.ruleSeq,
        correlationKey: winner.correlationKey,
        compositionId,
        memberIds: winner.orderKey.memberIds,
        messageSeqs: winner.members.map((member) => member.message.seq),
        orderKey: winner.orderKey,
      });
      this.recordSelection(basis);
      this.recordReserve(reserved);

      // State is fully committed; only now is anyone told about it.
      this.emit({ type: "candidate-formed", basis });
      this.emit({
        type: "composition-reserved",
        basis: reserved,
        record: this.toRecord(internal),
      });
      this.scheduleStarts();
    }
  }

  private recordBlocked(
    candidate: Candidate,
    allKeys: readonly CandidateOrderKey[],
  ): void {
    // The same candidate stays blocked until some live dispatch exits, and each
    // of those exits clears this set, so one record per blocked state is enough.
    const signature = [
      candidate.rule.snapshot.id,
      candidate.rule.snapshot.revision,
      candidate.correlationKey,
      candidate.orderKey.memberIds.join(","),
    ].join("|");
    if (this.blockedSignatures.has(signature)) return;
    this.blockedSignatures.add(signature);

    const basis = this.buildSelectionBasis(
      candidate,
      allKeys.filter((key) => key !== candidate.orderKey),
      undefined,
      "blocked",
    );
    const skipped: ReserveBasis = Object.freeze({
      kind: "skipped",
      ruleId: candidate.rule.snapshot.id,
      revision: candidate.rule.snapshot.revision,
      ruleSeq: candidate.rule.snapshot.ruleSeq,
      correlationKey: candidate.correlationKey,
      reason: "composition-limit",
      memberIds: candidate.orderKey.memberIds,
      orderKey: candidate.orderKey,
      limit: "compositions",
      usage: this.activeCompositionCount(),
      allowed: this.limits.maxCompositions,
    });
    this.recordSelection(basis);
    this.recordReserve(skipped);
    this.emit({ type: "candidate-formed", basis });
    this.emit({ type: "reserve-skipped", basis: skipped });
  }

  private buildSelectionBasis(
    candidate: Candidate,
    rivals: readonly CandidateOrderKey[],
    compositionId: CompositionId | undefined,
    reason: SelectionBasis["reason"],
  ): SelectionBasis {
    return Object.freeze({
      ruleId: candidate.rule.snapshot.id,
      revision: candidate.rule.snapshot.revision,
      ruleSeq: candidate.rule.snapshot.ruleSeq,
      correlationKey: candidate.correlationKey,
      channels: candidate.rule.channels,
      considered: candidate.considered,
      filteredOut: candidate.filteredOut,
      chosen: candidate.chosen,
      reason,
      compositionId,
      orderKey: candidate.orderKey,
      rivals: Object.freeze([...rivals]),
    });
  }

  private collectCandidates(): Candidate[] {
    const candidates: Candidate[] = [];
    if (this.queues.size === 0 || this.rules.size === 0) return candidates;
    for (const [correlationKey, byChannel] of this.queues) {
      if (!this.hasQueuedMessage(byChannel)) continue;
      for (const rule of this.rules.values()) {
        const candidate = this.buildCandidate(rule, correlationKey, byChannel);
        if (candidate) candidates.push(candidate);
      }
    }
    return candidates;
  }

  private hasQueuedMessage(
    byChannel: Map<ChannelName, Message[]>,
  ): boolean {
    for (const queue of byChannel.values()) if (queue.length > 0) return true;
    return false;
  }

  private buildCandidate(
    rule: ActiveRule,
    correlationKey: CorrelationKey,
    byChannel: Map<ChannelName, Message[]>,
  ): Candidate | null {
    const considered: Record<ChannelName, MessageId[]> = {};
    const filteredOut: Record<ChannelName, MessageId[]> = {};
    const chosen: Record<ChannelName, MessageId[]> = {};
    const members: CompositionMember[] = [];

    for (const channel of rule.channels) {
      const queue = byChannel.get(channel) ?? [];
      const ids: MessageId[] = [];
      const rejected: MessageId[] = [];
      const eligible: Message[] = [];
      for (const message of queue) {
        ids.push(message.id);
        if (rule.accept && !this.acceptMessage(rule, message)) {
          rejected.push(message.id);
          continue;
        }
        eligible.push(message);
      }
      considered[channel] = Object.freeze(ids);
      filteredOut[channel] = Object.freeze(rejected);
      const need = rule.requirements[channel]!;
      if (eligible.length < need) return null;
      const take = eligible.slice(0, need);
      chosen[channel] = Object.freeze(take.map((message) => message.id));
      for (const message of take) members.push({ channel, message });
    }

    let maxMemberSeq = 0;
    for (const member of members) {
      if (member.message.seq > maxMemberSeq) maxMemberSeq = member.message.seq;
    }
    const orderKey: CandidateOrderKey = Object.freeze({
      maxMemberSeq,
      ruleId: rule.snapshot.id,
      memberIds: Object.freeze(members.map((member) => member.message.id)),
    });

    return {
      rule,
      correlationKey,
      members,
      considered: Object.freeze(considered),
      filteredOut: Object.freeze(filteredOut),
      chosen: Object.freeze(chosen),
      orderKey,
    };
  }

  private acceptMessage(rule: ActiveRule, message: Message): boolean {
    if (!rule.accept) return true;
    try {
      return rule.accept(message) === true;
    } catch {
      return false;
    }
  }

  private nextCompositionId(): CompositionId {
    this.compositionCounter += 1;
    return `c${this.compositionCounter}`;
  }

  private removeFromQueue(message: Message): void {
    const queue = this.queues
      .get(message.correlationKey)
      ?.get(message.channel);
    if (!queue) throw new InvariantError(`queue missing for ${message.id}`);
    const index = queue.findIndex((entry) => entry.id === message.id);
    if (index < 0) {
      throw new InvariantError(`message ${message.id} not in its queue`);
    }
    queue.splice(index, 1);
  }

  // --------------------------------------------------------------- dispatch

  private scheduleStarts(): void {
    if (this.startScheduled || this.startable.size === 0) return;
    this.startScheduled = true;
    queueMicrotask(() => {
      this.startScheduled = false;
      this.runStarts();
    });
  }

  private runStarts(): void {
    const ids = [...this.startable];
    this.startable.clear();
    for (const id of ids) {
      const record = this.compositions.get(id);
      if (!record || record.status !== "reserved") continue;
      if (this.beforeStart) {
        this.startingIds.add(record.id);
        this.startsInFlight += 1;
        void this.startAfterBarrier(record);
      } else {
        this.commitStart(record);
      }
    }
    // A start notification may have reserved more work.
    this.scheduleStarts();
    this.checkIdle();
  }

  private async startAfterBarrier(record: InternalComposition): Promise<void> {
    try {
      await this.beforeStart!(this.toRecord(record));
    } catch (error) {
      // The hook is a coordination aid; a broken hook must not swallow the
      // dispatch or corrupt state, so record it and continue.
      this.notificationErrorsList.push(error);
    } finally {
      this.startsInFlight -= 1;
      this.startingIds.delete(record.id);
    }
    // A revocation may have landed while the barrier was pending. Then the
    // composition was returned whole and the adapter must never see it.
    if (record.status !== "reserved") {
      this.checkIdle();
      return;
    }
    this.commitStart(record);
  }

  private commitStart(record: InternalComposition): void {
    if (record.status !== "reserved") return;
    record.status = "started";
    for (const member of record.members) {
      const slot = this.outstanding.get(member.id);
      if (slot) {
        slot.state = "executing";
        slot.compositionId = record.id;
      }
    }
    this.journal({ type: "started", compositionId: record.id });
    this.recordStarted(record);
    this.emit({ type: "composition-started", record: this.toRecord(record) });
    this.invokeAdapter(record);
  }

  private invokeAdapter(record: InternalComposition): void {
    const context: AdapterContext = Object.freeze({
      composition: record.composition,
      correlationKey: record.correlationKey,
    });
    let result: Promise<TResult> | TResult;
    try {
      result = this.adapter(context);
    } catch (error) {
      this.fail(record, "adapter-threw", error);
      return;
    }
    let promise: Promise<TResult>;
    try {
      promise = Promise.resolve(result);
    } catch (error) {
      this.fail(record, "adapter-threw", error);
      return;
    }
    promise.then(
      () => this.succeed(record),
      (error: unknown) => this.fail(record, "adapter-rejected", error),
    );
  }

  private succeed(record: InternalComposition): void {
    if (record.status !== "started") return;
    record.status = "fulfilled";
    for (const member of record.members) this.outstanding.delete(member.id);
    this.journal({ type: "fulfilled", compositionId: record.id });
    this.blockedSignatures.clear();
    this.recordFulfilled(record);
    this.emitBatch([
      { type: "composition-fulfilled", record: this.toRecord(record) },
      ...record.members.map(
        (member) =>
          ({
            type: "message-consumed",
            compositionId: record.id,
            messageId: member.id,
            outcome: "fulfilled",
          }) as KernelEvent,
      ),
    ]);
    this.schedulePump();
    this.checkIdle();
  }

  private fail(
    record: InternalComposition,
    reason: DispatchFailure["reason"],
    error: unknown,
  ): void {
    if (record.status !== "started") return;
    record.status = "failed";
    for (const member of record.members) this.outstanding.delete(member.id);
    this.journal({ type: "failed", compositionId: record.id, reason });
    this.blockedSignatures.clear();
    const failure: DispatchFailure = Object.freeze({
      compositionId: record.id,
      ruleId: record.ruleId,
      revision: record.revision,
      correlationKey: record.correlationKey,
      composition: record.composition,
      memberIds: record.composition.orderKey.memberIds,
      memberSeqs: record.members.map((member) => member.seq),
      reason,
      error,
      retried: false,
    });
    this.recordFailure(failure);
    this.emitBatch([
      { type: "composition-failed", failure },
      ...record.members.map(
        (member) =>
          ({
            type: "message-consumed",
            compositionId: record.id,
            messageId: member.id,
            outcome: "failed",
          }) as KernelEvent,
      ),
    ]);
    // Started work may have had side effects. Its messages are spent and are
    // never retried or offered to another composition.
    this.schedulePump();
    this.checkIdle();
  }

  /**
   * Return a not-yet-started composition. Every member goes back at its
   * original registration position, so a message registered after the
   * reservation can never overtake a restored one, and no caller ever sees a
   * partial group.
   */
  private returnComposition(
    record: InternalComposition,
    reason: ReturnReason,
  ): ReturnBasis {
    if (record.status !== "reserved") {
      throw new InvariantError(`composition ${record.id} is not reserved`);
    }
    record.status = "returned";
    this.startable.delete(record.id);
    this.journal({ type: "returned", compositionId: record.id });
    // A reservation just freed a composition slot.
    this.blockedSignatures.clear();

    for (const member of record.members) {
      const slot = this.outstanding.get(member.id);
      if (!slot) {
        throw new InvariantError(`cannot return consumed message ${member.id}`);
      }
      if (slot.compositionId !== record.id || slot.state !== "reserved") {
        throw new InvariantError(
          `message ${member.id} is not reserved by ${record.id}`,
        );
      }
      slot.state = "queued";
      delete slot.compositionId;
      insertBySeq(
        this.channelQueue(member.correlationKey, member.channel),
        member,
      );
    }

    // Positions are measured only after every member is back in its queue.
    const members: ReturnedMember[] = record.members.map((member) => {
      const queue = this.channelQueue(member.correlationKey, member.channel);
      const position = queue.findIndex((entry) => entry.id === member.id);
      return Object.freeze({
        messageId: member.id,
        channel: member.channel,
        correlationKey: member.correlationKey,
        seq: member.seq,
        status: "restored" as const,
        position,
      });
    });

    return Object.freeze({
      kind: "returned",
      ruleId: record.ruleId,
      revision: record.revision,
      compositionId: record.id,
      correlationKey: record.correlationKey,
      reason,
      members: Object.freeze(members),
      complete: true,
    });
  }

  private toRecord(record: InternalComposition): DispatchRecord {
    return Object.freeze({
      compositionId: record.id,
      composition: record.composition,
      correlationKey: record.correlationKey,
      status: record.status,
    });
  }

  // ----------------------------------------------------------------- limits

  private activeCompositionCount(): number {
    let count = 0;
    for (const record of this.compositions.values()) {
      if (record.status === "reserved" || record.status === "started") count += 1;
    }
    return count;
  }

  private hasCompositionCapacity(): boolean {
    return this.activeCompositionCount() + 1 <= this.limits.maxCompositions;
  }

  private failLimit(
    limit: "messages" | "compositions",
    usage: number,
    attempted: number,
  ): never {
    const allowed =
      limit === "messages"
        ? this.limits.maxMessages
        : this.limits.maxCompositions;
    this.emit({ type: "limit-exceeded", limit, usage, attempted, allowed });
    throw new LimitExceededError(limit, usage, attempted, allowed);
  }

  // ------------------------------------------------------------ notification

  /**
   * Queue events and flush them once the outermost emit unwinds. Notification
   * handlers run synchronously and always after the state commit; anything they
   * register is queued behind the current events and never recursively
   * re-enters the dispatcher.
   */
  private emit(event: KernelEvent): void {
    this.emitBatch([event]);
  }

  /**
   * Append a durable record. Journaling is part of the commit: it runs before
   * the matching notification, so no delivered event can be missing from the
   * journal. A failing sink is recorded but cannot roll back an already
   * consistent in-memory commit.
   */
  private journal(entry: JournalEntry): void {
    if (!this.journalSink) return;
    try {
      this.journalSink(entry);
    } catch (error) {
      this.notificationErrorsList.push(error);
    }
  }

  private emitBatch(events: readonly KernelEvent[]): void {
    if (!this.notify) return;
    for (const event of events) this.notificationQueue.push(event);
    if (this.notifying) return;
    this.notifying = true;
    try {
      while (this.notificationQueue.length > 0) {
        const next = this.notificationQueue.shift()!;
        try {
          this.notify(next);
        } catch (error) {
          this.notificationErrorsList.push(error);
        }
      }
    } finally {
      this.notifying = false;
      if (this.deferredPump) {
        this.deferredPump = false;
        if (this.pumping) this.pumpRequested = true;
        else this.schedulePump();
      }
    }
  }

  get notificationErrors(): readonly unknown[] {
    return Object.freeze([...this.notificationErrorsList]);
  }

  clearNotificationErrors(): void {
    this.notificationErrorsList.length = 0;
  }

  // ------------------------------------------------------------------ trace

  private push(entry: TraceEntry): void {
    this.trace.push(entry);
    if (this.trace.length > this.traceRetention) {
      this.trace.shift();
      this.traceDropped += 1;
    }
  }

  private tick(): number {
    this.decisionClock += 1;
    return this.decisionClock;
  }

  private recordSelection(basis: SelectionBasis): void {
    this.push({ kind: "selection", basis, at: this.tick() });
  }

  private recordReserve(basis: ReserveBasis): void {
    this.push({ kind: "reserve", basis, at: this.tick() });
  }

  private recordReturn(basis: ReturnBasis): void {
    this.push({ kind: "return", basis, at: this.tick() });
  }

  private recordFailure(failure: DispatchFailure): void {
    this.push({ kind: "failure", failure, at: this.tick() });
  }

  private recordStarted(record: InternalComposition): void {
    this.push({
      kind: "started",
      compositionId: record.id,
      ruleId: record.ruleId,
      revision: record.revision,
      at: this.tick(),
    });
  }

  private recordFulfilled(record: InternalComposition): void {
    this.push({
      kind: "fulfilled",
      compositionId: record.id,
      ruleId: record.ruleId,
      revision: record.revision,
      at: this.tick(),
    });
  }

  traceEntries(): readonly TraceEntry[] {
    return Object.freeze([...this.trace]);
  }

  /** Hand back the retained trace and start a fresh window. */
  takeTrace(): readonly TraceEntry[] {
    const entries = this.trace;
    this.trace = [];
    return Object.freeze(entries);
  }

  // ------------------------------------------------------------------- reads

  usage(): UsageSnapshot {
    const messageDetails: MessageOccupancy[] = [];
    let queued = 0;
    let reserved = 0;
    let executing = 0;
    const perKey: Record<
      string,
      { messages: number; compositions: number }
    > = {};

    for (const slot of this.outstanding.values()) {
      const key = slot.message.correlationKey;
      const keyUsage = (perKey[key] ??= { messages: 0, compositions: 0 });
      keyUsage.messages += 1;
      if (slot.state === "queued") queued += 1;
      else if (slot.state === "reserved") reserved += 1;
      else executing += 1;
      messageDetails.push(
        Object.freeze({
          messageId: slot.message.id,
          correlationKey: key,
          channel: slot.message.channel,
          seq: slot.message.seq,
          state: slot.state,
          compositionId: slot.compositionId,
        }),
      );
    }
    messageDetails.sort((a, b) => a.seq - b.seq);

    const compositionDetails: CompositionOccupancy[] = [];
    let compReserved = 0;
    let compStarted = 0;
    for (const record of this.compositions.values()) {
      if (record.status !== "reserved" && record.status !== "started") continue;
      if (record.status === "reserved") compReserved += 1;
      else compStarted += 1;
      const keyUsage = (perKey[record.correlationKey] ??= {
        messages: 0,
        compositions: 0,
      });
      keyUsage.compositions += 1;
      compositionDetails.push(
        Object.freeze({
          compositionId: record.id,
          correlationKey: record.correlationKey,
          ruleId: record.ruleId,
          revision: record.revision,
          status: record.status,
        }),
      );
    }

    return Object.freeze({
      messages: Object.freeze({
        total: this.outstanding.size,
        queued,
        reserved,
        executing,
      }),
      compositions: Object.freeze({
        total: compReserved + compStarted,
        reserved: compReserved,
        started: compStarted,
      }),
      perKey: Object.freeze(perKey),
      messageDetails: Object.freeze(messageDetails),
      compositionDetails: Object.freeze(compositionDetails),
    });
  }

  snapshot(): StateSnapshot {
    const usage = this.usage();
    const compositions: DispatchRecord[] = [];
    for (const record of this.compositions.values()) {
      compositions.push(this.toRecord(record));
    }
    return Object.freeze({
      decisionClock: this.decisionClock,
      seqClock: this.seqClock,
      traceDropped: this.traceDropped,
      rules: this.activeRules(),
      outstanding: usage.messageDetails,
      compositions: Object.freeze(compositions),
      usage,
      trace: this.traceEntries(),
    });
  }

  getRule(ruleId: RuleId): RuleSnapshot | undefined {
    return this.rules.get(ruleId)?.snapshot;
  }

  activeRules(): readonly RuleSnapshot[] {
    return Object.freeze(
      [...this.rules.values()].map((rule) => rule.snapshot),
    );
  }

  getComposition(compositionId: CompositionId): DispatchRecord | undefined {
    const record = this.compositions.get(compositionId);
    return record ? this.toRecord(record) : undefined;
  }

  pendingMessage(messageId: MessageId): MessageOccupancy | undefined {
    const slot = this.outstanding.get(messageId);
    if (!slot) return undefined;
    return Object.freeze({
      messageId: slot.message.id,
      correlationKey: slot.message.correlationKey,
      channel: slot.message.channel,
      seq: slot.message.seq,
      state: slot.state,
      compositionId: slot.compositionId,
    });
  }

  /** Queued message ids per channel, in registration order. */
  queued(
    correlationKey: CorrelationKey,
    channel: ChannelName,
  ): readonly MessageId[] {
    return Object.freeze(
      (this.queues.get(correlationKey)?.get(channel) ?? []).map(
        (message) => message.id,
      ),
    );
  }

  /** Every composition this kernel ever reserved, in creation order. */
  allCompositions(): readonly DispatchRecord[] {
    return Object.freeze(
      [...this.compositions.values()].map((record) => this.toRecord(record)),
    );
  }

  // ------------------------------------------------------------------- idle

  private isIdle(): boolean {
    return (
      this.activeCompositionCount() === 0 &&
      this.startable.size === 0 &&
      this.startingIds.size === 0 &&
      this.startsInFlight === 0 &&
      !this.pumping &&
      !this.pumpRequested &&
      !this.notifying &&
      !this.deferredPump
    );
  }

  private checkIdle(): void {
    if (!this.isIdle() || this.idleWaiters.length === 0) return;
    const waiters = this.idleWaiters.splice(0, this.idleWaiters.length);
    for (const resolve of waiters) resolve();
  }

  /** Resolves once no dispatch is reserved, executing, or about to start. */
  whenIdle(): Promise<void> {
    if (this.isIdle()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  // -------------------------------------------------------------- invariants

  /**
   * Structural self-check. Returns human-readable violations; an empty array
   * means every message is in exactly one place, queues stay in registration
   * order, and no message is claimed by two live compositions.
   */
  invariantViolations(): string[] {
    const problems: string[] = [];
    const queuedInQueues = new Map<MessageId, number>();
    const claimed = new Map<MessageId, CompositionId>();

    for (const [key, byChannel] of this.queues) {
      for (const [channel, queue] of byChannel) {
        let previous = -1;
        for (const message of queue) {
          if (message.correlationKey !== key) {
            problems.push(`message ${message.id} sits in queue for ${key}`);
          }
          if (message.channel !== channel) {
            problems.push(`message ${message.id} sits in channel queue ${channel}`);
          }
          if (message.seq <= previous) {
            problems.push(
              `queue ${key}/${channel} is not in seq order at ${message.id}`,
            );
          }
          previous = message.seq;
          queuedInQueues.set(
            message.id,
            (queuedInQueues.get(message.id) ?? 0) + 1,
          );
        }
      }
    }

    for (const [id, slot] of this.outstanding) {
      if (slot.message.id !== id) {
        problems.push(`outstanding key mismatch for ${id}`);
      }
      if (slot.state === "queued") {
        const seen = queuedInQueues.get(id) ?? 0;
        if (seen !== 1) {
          problems.push(`queued message ${id} appears ${seen} times in queues`);
        }
        if (slot.compositionId !== undefined) {
          problems.push(
            `queued message ${id} still claims composition ${slot.compositionId}`,
          );
        }
      } else {
        if ((queuedInQueues.get(id) ?? 0) !== 0) {
          problems.push(`message ${id} is ${slot.state} but present in a queue`);
        }
        if (!slot.compositionId) {
          problems.push(`message ${id} is ${slot.state} without a composition`);
          continue;
        }
        const record = this.compositions.get(slot.compositionId);
        if (!record) {
          problems.push(
            `message ${id} references missing composition ${slot.compositionId}`,
          );
          continue;
        }
        if (record.status !== "reserved" && record.status !== "started") {
          problems.push(
            `message ${id} references ${record.status} composition ${record.id}`,
          );
        }
        const expectedState =
          record.status === "reserved" ? "reserved" : "executing";
        if (slot.state !== expectedState) {
          problems.push(
            `message ${id} state ${slot.state} disagrees with composition ${record.id}`,
          );
        }
        if (claimed.has(id)) {
          problems.push(
            `message ${id} claimed by ${claimed.get(id)} and ${record.id}`,
          );
        }
        claimed.set(id, record.id);
      }
    }

    for (const id of queuedInQueues.keys()) {
      if (!this.outstanding.has(id)) {
        problems.push(`queue contains untracked message ${id}`);
      }
    }

    for (const record of this.compositions.values()) {
      if (record.status !== "reserved" && record.status !== "started") continue;
      for (const member of record.members) {
        const slot = this.outstanding.get(member.id);
        if (!slot || slot.compositionId !== record.id) {
          problems.push(
            `composition ${record.id} member ${member.id} is not held by it`,
          );
        }
      }
      if (record.status === "reserved" && !this.startable.has(record.id)) {
        if (!this.startingIds.has(record.id)) {
          problems.push(
            `reserved composition ${record.id} is not scheduled to start`,
          );
        }
      }
    }

    for (const id of this.startable) {
      const record = this.compositions.get(id);
      if (!record || record.status !== "reserved") {
        problems.push(`startable composition ${id} is not reserved`);
      }
    }

    return problems;
  }

  assertInvariants(): void {
    const problems = this.invariantViolations();
    if (problems.length > 0) {
      throw new InvariantError(
        `kernel invariant violations:\n- ${problems.join("\n- ")}`,
      );
    }
  }
}

export function createKernel<TResult = unknown>(
  options: KernelOptions<TResult>,
): RendezvousKernel<TResult> {
  return new RendezvousKernel(options);
}
