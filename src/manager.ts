import { ViewSequenceAllocator } from './allocator.ts';
import { digestDelivery, digestPayload } from './digest.ts';
import { MANAGER_ID, sameMemberSet } from './protocol.ts';
import type {
  FrozenManifest,
  ManifestMessage,
  ManagementAdapter,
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
import type { Transport } from './transport.ts';
import { computeLost, computeUnion, sealDigest } from './union.ts';

export type RoundPhase =
  | 'idle'
  | 'collecting-manifests'
  | 'sealing'
  | 'waiting-acks'
  | 'opened'
  | 'aborted'
  | 'failed';

export interface ViewSpec {
  readonly view: ViewId;
  readonly members: readonly NodeId[];
}

export interface SwitchOutcome {
  readonly ok: boolean;
  readonly round: number;
  readonly fromView: ViewId;
  readonly newView: ViewId;
  readonly sealed: SealedViewResult | null;
  readonly reason: string | null;
  readonly acks: readonly NodeId[];
}

export interface ManagerOptions {
  readonly transport: Transport;
  /** Views the manager has configured, in order. Later views are newer. */
  readonly views: readonly ViewSpec[];
}

interface RoundState {
  round: number;
  readonly fromView: ViewId;
  readonly newView: ViewId;
  readonly survivors: readonly NodeId[];
  readonly removed: readonly NodeId[];
  phase: RoundPhase;
  readonly manifests: Map<NodeId, FrozenManifest>;
  sealed: SealedViewResult | null;
  union: readonly SealedEntry[] | null;
  unionDigest: string | null;
  readonly acks: Map<NodeId, SealAckMessage>;
  reason: string | null;
  request: ViewSwitchRequest | null;
}

/**
 * The trusted management adapter: owns view membership, the per-view sequence
 * allocators, and one switch round at a time.
 *
 * It is a node on the same transport, reachable at {@link MANAGER_ID}, so
 * control messages flow through the same FIFO queue as data messages. That
 * makes every interleaving reproducible.
 */
export class TrustedManager implements ManagementAdapter {
  private readonly transport: Transport;
  private readonly allocators = new Map<ViewId, ViewSequenceAllocator>();
  private readonly viewIndex = new Map<ViewId, number>();
  private readonly views: ViewSpec[];
  private activeView: ViewId;
  private roundCounter = 0;
  private round: RoundState | null = null;
  private lastOpenedRound = 0;

  constructor(options: ManagerOptions) {
    this.transport = options.transport;
    if (options.views.length === 0) {
      throw new Error('manager requires at least one configured view');
    }
    this.views = [...options.views];
    for (const [index, spec] of this.views.entries()) {
      if (this.viewIndex.has(spec.view)) {
        throw new Error(`duplicate view "${spec.view}"`);
      }
      if (spec.members.length === 0) {
        throw new Error(`view "${spec.view}" has no members`);
      }
      this.viewIndex.set(spec.view, index);
      this.allocators.set(spec.view, new ViewSequenceAllocator(spec.view));
    }
    this.activeView = this.views[0].view;
    this.transport.register(MANAGER_ID, (from, message) =>
      this.handle(from, message),
    );
  }

  // ---------------------------------------------------- ManagementAdapter

  publish(sender: NodeId, view: ViewId, payload: Payload): ViewMessage {
    if (view !== this.activeView) {
      throw new Error(
        `view "${view}" is not active; active view is "${this.activeView}"`,
      );
    }
    const members = this.membersOf(view);
    if (!members.includes(sender)) {
      throw new Error(`"${sender}" is not a member of view "${view}"`);
    }
    const allocator = this.allocatorFor(view);
    const { seq } = allocator.allocate(payload);
    return Object.freeze({
      kind: 'view-message',
      view,
      seq,
      sender,
      payload,
    });
  }

  membersOf(view: ViewId): readonly NodeId[] {
    const index = this.viewIndex.get(view);
    if (index === undefined) {
      throw new Error(`unknown view "${view}"`);
    }
    return this.views[index].members;
  }

  bindingFor(view: ViewId, seq: number): string | undefined {
    const allocator = this.allocators.get(view);
    return allocator === undefined ? undefined : allocator.bindingFor(seq);
  }

  allocatorFor(view: ViewId): ViewSequenceAllocator {
    const allocator = this.allocators.get(view);
    if (allocator === undefined) {
      throw new Error(`unknown view "${view}"`);
    }
    return allocator;
  }

  // ------------------------------------------------------------ accessors

  get view(): ViewId {
    return this.activeView;
  }

  get currentRound(): number {
    return this.roundCounter;
  }

  get roundPhase(): RoundPhase {
    return this.round === null ? 'idle' : this.round.phase;
  }

  highWaterOf(view: ViewId): number {
    const allocator = this.allocators.get(view);
    return allocator === undefined ? 0 : allocator.highWater;
  }

  // ------------------------------------------------------------- switching

  /**
   * Ask survivors to switch to the next configured view. Returns immediately;
   * callers drive the exchange with `transport.drain()` and then read
   * {@link outcome}.
   */
  requestSwitch(): ViewSwitchRequest {
    if (this.round !== null && this.round.phase !== 'opened' && this.round.phase !== 'aborted' && this.round.phase !== 'failed') {
      throw new Error(
        `cannot start a new round: round ${this.round.round} is ${this.round.phase}`,
      );
    }
    const index = this.viewIndex.get(this.activeView);
    if (index === undefined) {
      throw new Error(`unknown active view "${this.activeView}"`);
    }
    const next = this.views[index + 1];
    if (next === undefined) {
      throw new Error(`no view configured after "${this.activeView}"`);
    }
    const fromMembers = this.membersOf(this.activeView);
    const survivors = [...next.members];
    const removed = fromMembers.filter((member) => !survivors.includes(member));
    const allocator = this.allocatorFor(this.activeView);
    allocator.freeze();
    this.roundCounter += 1;
    const request: ViewSwitchRequest = Object.freeze({
      kind: 'switch-request',
      round: this.roundCounter,
      fromView: this.activeView,
      newView: next.view,
      survivors: Object.freeze(survivors),
      removed: Object.freeze(removed),
      highWater: allocator.highWater,
    });
    this.round = {
      round: this.roundCounter,
      fromView: this.activeView,
      newView: next.view,
      survivors,
      removed,
      phase: 'collecting-manifests',
      manifests: new Map(),
      sealed: null,
      union: null,
      unionDigest: null,
      acks: new Map(),
      reason: null,
      request,
    };
    for (const survivor of survivors) {
      this.transport.send(MANAGER_ID, survivor, request);
    }
    return request;
  }

  /**
   * Retry the current round with a fresh round number. Works after a failure,
   * an abort, or a stalled round. Survivors keep every confirmed fact and a
   * strictly newer round supersedes any round still in flight.
   */
  retry(): ViewSwitchRequest {
    if (this.round === null) {
      throw new Error('no round to retry');
    }
    if (this.round.phase === 'opened') {
      throw new Error('round already opened; start a new round instead');
    }
    const previous = this.round;
    this.roundCounter += 1;
    const request: ViewSwitchRequest = Object.freeze({
      kind: 'switch-request',
      round: this.roundCounter,
      fromView: previous.fromView,
      newView: previous.newView,
      survivors: previous.survivors,
      removed: previous.removed,
      highWater: this.highWaterOf(previous.fromView),
    });
    this.round = {
      round: this.roundCounter,
      fromView: previous.fromView,
      newView: previous.newView,
      survivors: previous.survivors,
      removed: previous.removed,
      phase: 'collecting-manifests',
      manifests: new Map(),
      sealed: null,
      union: null,
      unionDigest: null,
      acks: new Map(),
      reason: null,
      request,
    };
    for (const survivor of previous.survivors) {
      this.transport.send(MANAGER_ID, survivor, request);
    }
    return request;
  }

  /** Abort the active round; confirmed facts stay with survivors for retries. */
  abort(reason: string): void {
    const round = this.round;
    if (round === null) return;
    if (round.phase === 'opened') {
      throw new Error('cannot abort an opened round');
    }
    this.fail(reason);
  }

  /**
   * Re-send the `open-view` authorisation for the round that already opened.
   * Used to heal a survivor that missed the original message; it is the *same*
   * round, so it can never open a different view.
   */
  retransmitOpen(): void {
    const round = this.round;
    if (round === null || round.phase !== 'opened' || round.sealed === null) {
      throw new Error('no opened round to retransmit');
    }
    const open: OpenViewMessage = Object.freeze({
      kind: 'open-view',
      round: round.round,
      fromView: round.fromView,
      newView: round.newView,
      sealedDigest: round.sealed.digest,
      survivors: Object.freeze([...round.survivors]),
    });
    for (const survivor of round.survivors) {
      this.transport.send(MANAGER_ID, survivor, open);
    }
  }

  /**
   * Deterministic timeout tick: call after the transport is idle. If the round
   * has not opened, it is treated as stalled and failed, so survivors retain
   * their confirmed facts and the caller can retry. A completed round is left
   * untouched.
   */
  tick(reason = 'round stalled'): void {
    const round = this.round;
    if (round === null) return;
    if (
      round.phase === 'opened' ||
      round.phase === 'failed' ||
      round.phase === 'aborted'
    ) {
      return;
    }
    this.fail(reason);
  }

  get outcome(): SwitchOutcome | null {
    const round = this.round;
    if (round === null) return null;
    return {
      ok: round.phase === 'opened',
      round: round.round,
      fromView: round.fromView,
      newView: round.newView,
      sealed: round.sealed,
      reason: round.reason,
      acks: [...round.acks.keys()].sort(),
    };
  }

  // ---------------------------------------------------------------- intake

  private handle(from: NodeId, message: unknown): void {
    if (typeof message !== 'object' || message === null) return;
    const kind = (message as { kind?: unknown }).kind;
    switch (kind) {
      case 'manifest':
        this.receiveManifest(from, message as ManifestMessage);
        break;
      case 'seal-ack':
        this.receiveAck(from, message as SealAckMessage);
        break;
      case 'round-failed':
        this.receiveFailure(from, message as RoundFailedMessage);
        break;
      default:
        break;
    }
  }

  private receiveManifest(from: NodeId, message: ManifestMessage): void {
    const round = this.round;
    if (round === null || round.phase !== 'collecting-manifests') return;
    if (message.round !== round.round || message.view !== round.fromView) return;
    if (from !== message.manifest.node) return;
    if (!round.survivors.includes(from)) return;
    if (round.manifests.has(from)) {
      if (
        JSON.stringify(round.manifests.get(from)) !==
        JSON.stringify(message.manifest)
      ) {
        this.fail('conflicting manifests for one survivor');
      }
      return;
    }
    round.manifests.set(from, message.manifest);
    if (round.manifests.size < round.survivors.length) return;

    let result;
    try {
      result = computeUnion(
        round.fromView,
        this.highWaterOf(round.fromView),
        round.manifests,
      );
    } catch (error) {
      this.fail(
        error instanceof Error ? error.message : 'union computation failed',
      );
      return;
    }
    const lost = computeLost(this.highWaterOf(round.fromView), result.entries);
    const digest = sealDigest(round.fromView, result.entries, lost);
    round.sealed = Object.freeze({
      view: round.fromView,
      round: round.round,
      deliveredSeqs: Object.freeze(result.entries.map((entry) => entry.seq)),
      lostSeqs: Object.freeze([...lost]),
      digest,
    });
    round.union = result.entries;
    round.unionDigest = digest;
    round.phase = 'sealing';
    // Broadcast the authoritative sealed set; survivors validate it against
    // their frozen facts and backfill whatever they are missing.
    const sealedSet: SealedSetMessage = Object.freeze({
      kind: 'sealed-set',
      round: round.round,
      view: round.fromView,
      highWater: this.highWaterOf(round.fromView),
      union: result.entries,
      lost,
      digest,
    });
    for (const survivor of round.survivors) {
      this.transport.send(MANAGER_ID, survivor, sealedSet);
    }
  }

  private receiveAck(from: NodeId, message: SealAckMessage): void {
    const round = this.round;
    if (round === null || round.sealed === null) return;
    if (
      round.phase !== 'sealing' &&
      round.phase !== 'waiting-acks'
    ) {
      return;
    }
    if (
      message.round !== round.round ||
      message.view !== round.fromView ||
      message.node !== from
    ) {
      return;
    }
    if (!round.survivors.includes(from)) return;
    const expected = round.sealed;
    const expectedPrefix =
      expected.deliveredSeqs.length === 0
        ? 0
        : expected.deliveredSeqs[expected.deliveredSeqs.length - 1];
    if (
      message.prefixSeq !== expectedPrefix ||
      message.deliveredCount !== expected.deliveredSeqs.length
    ) {
      this.fail(`survivor "${from}" acked a different prefix`);
      return;
    }
    // Every survivor must have delivered the same ordered payloads, not just
    // the same set: verify the delivery digest the survivor reported.
    if (round.union !== null) {
      const expectedDelivery = digestDelivery(
        round.union.map((entry) => ({
          view: round.fromView,
          seq: entry.seq,
          digest: entry.digest,
        })),
      );
      if (message.tailDigest !== expectedDelivery) {
        this.fail(`survivor "${from}" acked a different delivered sequence`);
        return;
      }
    }
    if (round.acks.has(from)) return;
    round.acks.set(from, message);
    round.phase = 'waiting-acks';
    if (round.acks.size < round.survivors.length) return;

    // Every survivor agrees on the same old-view ending: open the new view.
    if (round.unionDigest === null) {
      this.fail('sealed set digest missing at ack time');
      return;
    }
    for (const ack of round.acks.values()) {
      if (ack.unionDigest !== round.unionDigest) {
        this.fail('survivors disagree on the sealed union');
        return;
      }
    }
    round.phase = 'opened';
    this.lastOpenedRound = round.round;
    const open: OpenViewMessage = Object.freeze({
      kind: 'open-view',
      round: round.round,
      fromView: round.fromView,
      newView: round.newView,
      sealedDigest: expected.digest,
      survivors: Object.freeze([...round.survivors]),
    });
    for (const survivor of round.survivors) {
      this.transport.send(MANAGER_ID, survivor, open);
    }
    this.activeView = round.newView;
  }

  private receiveFailure(from: NodeId, message: RoundFailedMessage): void {
    const round = this.round;
    if (round === null) return;
    if (message.round !== round.round || message.view !== round.fromView) return;
    if (!round.survivors.includes(from)) return;
    this.fail(`survivor "${from}" reported: ${message.reason}`);
  }

  private fail(reason: string): void {
    const round = this.round;
    if (round === null) return;
    if (round.phase === 'opened') return;
    round.phase = 'failed';
    round.reason = reason;
    const abort: RoundAbortMessage = {
      kind: 'round-abort',
      round: round.round,
      view: round.fromView,
      reason,
    };
    for (const survivor of round.survivors) {
      this.transport.send(MANAGER_ID, survivor, abort);
    }
  }

  /** Sanity checks used by tests: membership and allocator invariants. */
  verifyBindings(view: ViewId, messages: readonly ViewMessage[]): void {
    for (const message of messages) {
      const digest = digestPayload(message.payload);
      const bound = this.bindingFor(view, message.seq);
      if (bound !== digest) {
        throw new Error(
          `message seq ${message.seq} in view "${view}" does not match its allocator binding`,
        );
      }
    }
  }

  /** Members of a view, as configured by the trusted source. */
  configuredMembers(view: ViewId): readonly NodeId[] {
    return this.membersOf(view);
  }

  /** True when two nodes are configured for the same view membership. */
  sameViewMembers(view: ViewId, members: readonly NodeId[]): boolean {
    return sameMemberSet(this.membersOf(view), members);
  }

  /** Last round number that reached the opened phase. */
  get lastOpened(): number {
    return this.lastOpenedRound;
  }
}

export { MANAGER_ID };
