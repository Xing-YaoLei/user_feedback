import { digestDelivery, digestPayload } from './digest.ts';
import { freezeManifest, isViewMessage, MANAGER_ID } from './protocol.ts';
import type {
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
  SealAckMessage,
  SealedEntry,
  SealedSetMessage,
  SealedViewResult,
  ViewId,
  ViewMessage,
  ViewSwitchRequest,
} from './protocol.ts';
import { computeLost, computeUnion, sealDigest, unionPrefixSeq } from './union.ts';
import type { Transport } from './transport.ts';

export type SurvivorStatus =
  /** In a view: publishes and delivers contiguous messages. */
  | 'normal'
  /** Round active: no old-view sends or normal deliveries; control continues. */
  | 'switching'
  /** Delivered the whole sealed union, waiting for open-view authorisation. */
  | 'sealed'
  /** Round failed or aborted: facts retained, old view halted, retry-ready. */
  | 'halted'
  /** Removed by the manager: not a survivor, never contacted. */
  | 'removed';

export interface DeliveredRecord {
  readonly node: NodeId;
  readonly view: ViewId;
  readonly seq: number;
  readonly sender: NodeId;
  readonly payload: Payload;
  readonly digest: string;
}

export type SurvivorEvent =
  | { readonly type: 'publish'; readonly view: ViewId; readonly seq: number }
  | { readonly type: 'receive'; readonly view: ViewId; readonly seq: number }
  | { readonly type: 'stage'; readonly view: ViewId; readonly seq: number }
  | {
      readonly type: 'deliver';
      readonly view: ViewId;
      readonly seq: number;
      readonly duringSwitch: boolean;
    }
  | {
      readonly type: 'switch-start';
      readonly view: ViewId;
      readonly round: number;
      readonly newView: ViewId;
    }
  | {
      readonly type: 'sealed-set';
      readonly view: ViewId;
      readonly round: number;
      readonly union: readonly number[];
      readonly lost: readonly number[];
      readonly digest: string;
    }
  | {
      readonly type: 'backfill-request';
      readonly view: ViewId;
      readonly round: number;
      readonly to: NodeId;
      readonly seqs: readonly number[];
    }
  | {
      readonly type: 'backfill-served';
      readonly view: ViewId;
      readonly round: number;
      readonly to: NodeId;
      readonly seqs: readonly number[];
    }
  | {
      readonly type: 'backfill-applied';
      readonly view: ViewId;
      readonly round: number;
      readonly from: NodeId;
      readonly seqs: readonly number[];
    }
  | {
      readonly type: 'sealed';
      readonly view: ViewId;
      readonly round: number;
      readonly seqs: readonly number[];
      readonly lost: readonly number[];
      readonly digest: string;
    }
  | {
      readonly type: 'opened';
      readonly fromView: ViewId;
      readonly newView: ViewId;
      readonly round: number;
    }
  | {
      readonly type: 'round-aborted';
      readonly view: ViewId;
      readonly round: number;
      readonly reason: string;
    }
  | { readonly type: 'duplicate'; readonly view: ViewId; readonly seq: number }
  | { readonly type: 'conflict'; readonly view: ViewId; readonly seq: number }
  | { readonly type: 'rejected'; readonly reason: string }
  | { readonly type: 'removed' };

interface Held {
  readonly message: ViewMessage;
  readonly digest: string;
}

interface SwitchState {
  round: number;
  readonly fromView: ViewId;
  readonly newView: ViewId;
  readonly survivors: readonly NodeId[];
  readonly highWater: number;
  /** Frozen snapshot of delivered + staged payloads for `fromView`. */
  readonly frozen: Map<number, Held>;
  /** Peer manifests received this round, keyed by peer. */
  readonly peerManifests: Map<NodeId, FrozenManifest>;
  union: readonly SealedEntry[] | null;
  unionDigest: string | null;
  lost: readonly number[] | null;
  /** Union sequence numbers still missing locally. */
  readonly pending: Set<number>;
  /** Payloads obtained from peers during this round. */
  readonly backfilled: Map<number, Held>;
  sealed: SealedViewResult | null;
  ackSent: boolean;
}

export interface SurvivorOptions {
  readonly id: NodeId;
  readonly view: ViewId;
  readonly transport: Transport;
  readonly adapter: ManagementAdapter;
  readonly onDeliver?: (record: DeliveredRecord) => void;
}

export interface SurvivorSnapshot {
  readonly id: NodeId;
  readonly view: ViewId;
  readonly status: SurvivorStatus;
  readonly inventory: readonly [number, ViewMessage, string][];
  readonly deliveredOrder: readonly number[];
  readonly sealedHistory: readonly [ViewId, SealedViewResult][];
  readonly lastRoundSeen: readonly [ViewId, number][];
  readonly switchState: {
    readonly round: number;
    readonly fromView: ViewId;
    readonly newView: ViewId;
    readonly survivors: readonly NodeId[];
    readonly highWater: number;
    readonly frozen: readonly [number, ViewMessage, string][];
    readonly peerManifests: readonly [NodeId, FrozenManifest][];
    readonly union: readonly SealedEntry[] | null;
    readonly unionDigest: string | null;
    readonly lost: readonly number[] | null;
    readonly pending: readonly number[];
    readonly backfilled: readonly [number, ViewMessage, string][];
    readonly sealed: SealedViewResult | null;
    readonly ackSent: boolean;
  } | null;
}

export class NewSendBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NewSendBlockedError';
  }
}

/**
 * A survivor of a view switch.
 *
 * Normal phase: publishes through the trusted adapter (which owns the per-view
 * allocator) and delivers received payloads in contiguous sequence order,
 * buffering gaps as *staged* while retaining everything already delivered.
 *
 * Switching phase: no new sends and no normal deliveries. The survivor freezes
 * its inventory, exchanges manifests, validates the manager's sealed set against
 * its own frozen facts, backfills missing payloads from peers, then delivers the
 * whole sealed union in ascending sequence order and acks.
 *
 * Only after the manager confirms every survivor produced the identical ending
 * is `open-view` accepted and the new view opened.
 */
export class Survivor {
  readonly id: NodeId;
  private view: ViewId;
  private status: SurvivorStatus = 'normal';
  private readonly transport: Transport;
  private readonly adapter: ManagementAdapter;
  private readonly onDeliver: ((record: DeliveredRecord) => void) | undefined;

  /** Everything held for the current view (delivered + staged), by seq. */
  private inventory = new Map<number, Held>();
  /** Sequence numbers handed to the application in the current view. */
  private deliveredOrder: number[] = [];
  private deliveredSet = new Set<number>();
  /** Next sequence number that can be delivered contiguously. */
  private nextDeliverySeq = 1;
  private sealedHistory = new Map<ViewId, SealedViewResult>();
  /** Highest round already accepted for each implicated old view. */
  private lastRoundSeen = new Map<ViewId, number>();
  private switchState: SwitchState | null = null;

  readonly events: SurvivorEvent[] = [];

  constructor(options: SurvivorOptions) {
    this.id = options.id;
    this.view = options.view;
    this.transport = options.transport;
    this.adapter = options.adapter;
    this.onDeliver = options.onDeliver;
    this.transport.register(this.id, (from, message) =>
      this.handle(from, message),
    );
  }

  // ---------------------------------------------------------------- getters

  get currentView(): ViewId {
    return this.view;
  }

  get currentStatus(): SurvivorStatus {
    return this.status;
  }

  get deliveredSeqs(): readonly number[] {
    return this.deliveredOrder.slice();
  }

  get sealedViews(): ReadonlyMap<ViewId, SealedViewResult> {
    return new Map(this.sealedHistory);
  }

  get round(): number | null {
    return this.switchState === null ? null : this.switchState.round;
  }

  /** Sequence numbers this node still needs before it can seal, if any. */
  get pendingSeqs(): readonly number[] {
    return this.switchState === null ? [] : [...this.switchState.pending];
  }

  // --------------------------------------------------------------- publish

  /**
   * Publish a new message in the current view. Blocked unless in normal phase;
   * sequence numbers always come from the trusted adapter.
   */
  publish(payload: Payload): ViewMessage {
    if (this.status !== 'normal') {
      throw new NewSendBlockedError(
        `node "${this.id}" cannot send in status "${this.status}"`,
      );
    }
    const message = this.adapter.publish(this.id, this.view, payload);
    for (const member of this.adapter.membersOf(this.view)) {
      if (member === this.id) continue;
      this.transport.send(this.id, member, message);
    }
    this.applyViewMessage(message);
    this.events.push({ type: 'publish', view: this.view, seq: message.seq });
    return message;
  }

  // --------------------------------------------------------------- inbound

  private handle(from: NodeId, message: unknown): void {
    if (isViewMessage(message)) {
      this.receiveViewMessage(message, from);
      return;
    }
    if (typeof message !== 'object' || message === null) return;
    switch ((message as ControlMessage).kind) {
      case 'switch-request':
        this.receiveSwitchRequest(message as ViewSwitchRequest);
        break;
      case 'manifest':
        this.receiveManifest(message as ManifestMessage, from);
        break;
      case 'sealed-set':
        this.receiveSealedSet(message as SealedSetMessage);
        break;
      case 'backfill-request':
        this.receiveBackfillRequest(message as BackfillRequestMessage, from);
        break;
      case 'backfill-response':
        this.receiveBackfillResponse(message as BackfillResponseMessage, from);
        break;
      case 'open-view':
        this.receiveOpenView(message as OpenViewMessage);
        break;
      case 'round-abort':
        this.receiveAbort(message as RoundAbortMessage);
        break;
      case 'seal-ack':
      case 'round-failed':
        // Survivors never act on these; only the trusted manager consumes them.
        break;
      default:
        break;
    }
  }

  private receiveViewMessage(message: ViewMessage, from: NodeId): void {
    // Data plane is frozen outside the normal phase: while a round runs,
    // payloads arrive only through the verified backfill channel.
    if (this.status !== 'normal') {
      this.events.push({ type: 'rejected', reason: 'data-frozen' });
      return;
    }
    if (message.view !== this.view) {
      this.events.push({ type: 'rejected', reason: 'stale-view' });
      return;
    }
    if (from !== message.sender) {
      this.events.push({ type: 'rejected', reason: 'sender-spoof' });
      return;
    }
    if (!this.adapter.membersOf(message.view).includes(message.sender)) {
      this.events.push({ type: 'rejected', reason: 'non-member' });
      return;
    }
    this.applyViewMessage(message);
  }

  private applyViewMessage(message: ViewMessage): void {
    const digest = digestPayload(message.payload);
    const bound = this.adapter.bindingFor(message.view, message.seq);
    if (bound !== undefined && bound !== digest) {
      this.events.push({
        type: 'conflict',
        view: message.view,
        seq: message.seq,
      });
      return;
    }
    const existing = this.inventory.get(message.seq);
    if (existing !== undefined) {
      this.events.push({
        type: existing.digest === digest ? 'duplicate' : 'conflict',
        view: message.view,
        seq: message.seq,
      });
      return;
    }
    this.inventory.set(message.seq, { message, digest });
    this.events.push({
      type: 'receive',
      view: message.view,
      seq: message.seq,
    });
    this.advanceDelivery();
    if (!this.deliveredSet.has(message.seq)) {
      this.events.push({ type: 'stage', view: message.view, seq: message.seq });
    }
  }

  private advanceDelivery(): void {
    while (this.inventory.has(this.nextDeliverySeq)) {
      const held = this.inventory.get(this.nextDeliverySeq) as Held;
      this.deliver(held, false);
      this.nextDeliverySeq += 1;
    }
  }

  private deliver(held: Held, duringSwitch: boolean): void {
    const message = held.message;
    this.deliveredOrder.push(message.seq);
    this.deliveredSet.add(message.seq);
    this.events.push({
      type: 'deliver',
      view: message.view,
      seq: message.seq,
      duringSwitch,
    });
    if (this.onDeliver !== undefined) {
      this.onDeliver({
        node: this.id,
        view: message.view,
        seq: message.seq,
        sender: message.sender,
        payload: message.payload,
        digest: held.digest,
      });
    }
  }

  // ----------------------------------------------------------- switch start

  private receiveSwitchRequest(request: ViewSwitchRequest): void {
    if (!request.survivors.includes(this.id)) {
      // The trusted manager removed this node: stop participating entirely.
      this.status = 'removed';
      this.events.push({ type: 'removed' });
      return;
    }
    if (request.fromView !== this.view) {
      this.events.push({ type: 'rejected', reason: 'stale-switch-view' });
      return;
    }
    const last = this.lastRoundSeen.get(request.fromView);
    const active = this.switchState;
    if (
      active !== null &&
      active.fromView === request.fromView &&
      active.round === request.round &&
      (this.status === 'switching' || this.status === 'sealed')
    ) {
      // Duplicate delivery of the same request: idempotent, ignore.
      this.events.push({ type: 'rejected', reason: 'duplicate-switch' });
      return;
    }
    if (last !== undefined && request.round <= last) {
      // A stale control message must never start (or restart) a round, and a
      // response from an old round can never open a newer one.
      this.events.push({ type: 'rejected', reason: 'stale-round' });
      return;
    }
    if (this.status === 'switching' || this.status === 'sealed') {
      // A strictly newer round for the same old view is an explicit retry by
      // the trusted manager. It supersedes the stalled round while every
      // confirmed fact (frozen inventory + backfilled payloads + deliveries)
      // is carried forward. Only one round per old view is ever active.
      this.events.push({ type: 'rejected', reason: 'superseded' });
    }
    if (this.status === 'removed') {
      this.events.push({ type: 'rejected', reason: 'node-removed' });
      return;
    }
    if (
      this.status !== 'normal' &&
      this.status !== 'halted' &&
      this.status !== 'switching' &&
      this.status !== 'sealed'
    ) {
      this.events.push({ type: 'rejected', reason: 'unexpected-status' });
      return;
    }

    let frozen: Map<number, Held>;
    if (this.status === 'normal') {
      frozen = this.snapshotInventory();
    } else {
      // Retry (or supersede): keep every confirmed fact from the previous
      // round plus anything backfilled into it, and never drop a payload.
      frozen = new Map<number, Held>();
      const previous = this.switchState;
      if (previous !== null) {
        for (const [seq, held] of previous.frozen) frozen.set(seq, held);
        for (const [seq, held] of previous.backfilled) frozen.set(seq, held);
      }
      for (const [seq, held] of this.inventory) {
        if (!frozen.has(seq)) frozen.set(seq, held);
      }
    }
    this.lastRoundSeen.set(request.fromView, request.round);
    this.beginRound(request, frozen);
  }

  private snapshotInventory(): Map<number, Held> {
    const frozen = new Map<number, Held>();
    for (const [seq, held] of this.inventory) frozen.set(seq, held);
    return frozen;
  }

  private beginRound(
    request: ViewSwitchRequest,
    frozen: Map<number, Held>,
  ): void {
    this.status = 'switching';
    this.switchState = {
      round: request.round,
      fromView: request.fromView,
      newView: request.newView,
      survivors: [...request.survivors],
      highWater: request.highWater,
      frozen,
      peerManifests: new Map(),
      union: null,
      unionDigest: null,
      lost: null,
      pending: new Set(),
      backfilled: new Map(),
      sealed: null,
      ackSent: false,
    };
    this.events.push({
      type: 'switch-start',
      view: request.fromView,
      round: request.round,
      newView: request.newView,
    });
    this.broadcastManifest();
  }

  private buildManifest(): FrozenManifest {
    const state = this.switchState as SwitchState;
    const entries: InventoryEntry[] = [];
    for (const [seq, held] of state.frozen) {
      entries.push({ view: state.fromView, seq, digest: held.digest });
    }
    return freezeManifest({
      node: this.id,
      fromView: state.fromView,
      round: state.round,
      entries,
      delivered: this.deliveredOrder.slice(),
    });
  }

  private broadcastManifest(): void {
    const state = this.switchState as SwitchState;
    const manifest = this.buildManifest();
    const message: ManifestMessage = {
      kind: 'manifest',
      round: state.round,
      view: state.fromView,
      manifest,
    };
    for (const survivor of state.survivors) {
      if (survivor === this.id) continue;
      this.transport.send(this.id, survivor, message);
    }
    this.transport.send(this.id, MANAGER_ID, message);
  }

  private receiveManifest(message: ManifestMessage, from: NodeId): void {
    const state = this.switchState;
    if (state === null) {
      this.events.push({ type: 'rejected', reason: 'manifest-no-round' });
      return;
    }
    if (message.round !== state.round || message.view !== state.fromView) {
      this.events.push({ type: 'rejected', reason: 'manifest-stale-round' });
      return;
    }
    if (from !== message.manifest.node) {
      this.events.push({ type: 'rejected', reason: 'manifest-spoof' });
      return;
    }
    if (!state.survivors.includes(message.manifest.node)) {
      this.events.push({ type: 'rejected', reason: 'manifest-non-survivor' });
      return;
    }
    if (
      message.manifest.fromView !== state.fromView ||
      message.manifest.round !== state.round
    ) {
      this.events.push({ type: 'rejected', reason: 'manifest-mismatch' });
      return;
    }
    const existing = state.peerManifests.get(message.manifest.node);
    if (existing !== undefined) {
      if (JSON.stringify(existing) !== JSON.stringify(message.manifest)) {
        this.failRound('conflicting manifests for one survivor');
      }
      return;
    }
    state.peerManifests.set(message.manifest.node, message.manifest);
  }

  // -------------------------------------------------------------- sealing

  private receiveSealedSet(message: SealedSetMessage): void {
    const state = this.switchState;
    if (state === null || this.status !== 'switching') {
      this.events.push({ type: 'rejected', reason: 'sealed-set-no-round' });
      return;
    }
    if (message.round !== state.round || message.view !== state.fromView) {
      this.events.push({ type: 'rejected', reason: 'sealed-set-stale-round' });
      return;
    }
    if (state.union !== null) {
      if (state.unionDigest !== message.digest) {
        this.failRound('two different sealed sets for one round');
      }
      return;
    }
    if (!Number.isInteger(message.highWater) || message.highWater < 0) {
      this.failRound('sealed set has an invalid high-water mark');
      return;
    }
    if (message.highWater > state.highWater) {
      // The manager cannot allocate after freezing; a larger high-water would
      // mean old-view messages outside the frozen manifests.
      this.failRound('sealed set high-water exceeds the frozen request');
      return;
    }

    const entries = message.union;
    // Defense in depth: verify the manager's union against our own frozen
    // manifest and the peer manifests we exchanged.
    const self = this.buildManifest();
    const digests = new Map<number, string>();
    for (const entry of entries) {
      digests.set(entry.seq, entry.digest);
    }
    for (const entry of self.entries) {
      const digest = digests.get(entry.seq);
      if (digest !== undefined && digest !== entry.digest) {
        this.failRound(`sealed set contradicts our own payload at seq ${entry.seq}`);
        return;
      }
    }
    if (state.peerManifests.size === state.survivors.length - 1) {
      const manifests = new Map<NodeId, FrozenManifest>(state.peerManifests);
      manifests.set(this.id, self);
      let local;
      try {
        local = computeUnion(state.fromView, message.highWater, manifests);
      } catch (error) {
        this.failRound(
          error instanceof Error ? error.message : 'peer union failed',
        );
        return;
      }
      const localLost = computeLost(message.highWater, local.entries);
      if (sealDigest(state.fromView, local.entries, localLost) !== message.digest) {
        this.failRound('sealed set disagrees with the exchanged manifests');
        return;
      }
    }

    const expectedLost = computeLost(message.highWater, entries);
    if (
      expectedLost.length !== message.lost.length ||
      expectedLost.some((seq, index) => seq !== message.lost[index])
    ) {
      this.failRound('sealed set has an inconsistent lost list');
      return;
    }
    for (const entry of entries) {
      const bound = this.adapter.bindingFor(state.fromView, entry.seq);
      if (bound !== undefined && bound !== entry.digest) {
        this.failRound(`seq ${entry.seq} contradicts the allocator binding`);
        return;
      }
    }

    state.union = entries;
    state.unionDigest = message.digest;
    state.lost = [...message.lost];
    this.events.push({
      type: 'sealed-set',
      view: state.fromView,
      round: state.round,
      union: entries.map((entry) => entry.seq),
      lost: state.lost,
      digest: message.digest,
    });

    const requests = new Map<NodeId, number[]>();
    for (const entry of entries) {
      if (state.frozen.has(entry.seq) || state.backfilled.has(entry.seq)) {
        continue;
      }
      state.pending.add(entry.seq);
      for (const holder of entry.holders) {
        if (holder === this.id) continue;
        const list = requests.get(holder);
        if (list === undefined) requests.set(holder, [entry.seq]);
        else list.push(entry.seq);
      }
    }
    if (state.pending.size === 0) {
      this.finalizeSeal();
      return;
    }
    for (const [holder, seqs] of requests) {
      const request: BackfillRequestMessage = {
        kind: 'backfill-request',
        round: state.round,
        view: state.fromView,
        requester: this.id,
        seqs: [...seqs].sort((a, b) => a - b),
      };
      this.events.push({
        type: 'backfill-request',
        view: state.fromView,
        round: state.round,
        to: holder,
        seqs: request.seqs,
      });
      this.transport.send(this.id, holder, request);
    }
  }

  private receiveBackfillRequest(
    message: BackfillRequestMessage,
    from: NodeId,
  ): void {
    const state = this.switchState;
    if (state === null) {
      this.events.push({ type: 'rejected', reason: 'backfill-no-round' });
      return;
    }
    if (message.round !== state.round || message.view !== state.fromView) {
      this.events.push({ type: 'rejected', reason: 'backfill-stale-round' });
      return;
    }
    if (from !== message.requester) {
      this.events.push({ type: 'rejected', reason: 'backfill-spoof' });
      return;
    }
    if (!state.survivors.includes(message.requester)) {
      this.events.push({ type: 'rejected', reason: 'backfill-non-survivor' });
      return;
    }
    const payloads: ViewMessage[] = [];
    for (const seq of message.seqs) {
      const held = state.frozen.get(seq) ?? state.backfilled.get(seq);
      if (held !== undefined) payloads.push(held.message);
    }
    if (payloads.length > 0) {
      this.events.push({
        type: 'backfill-served',
        view: state.fromView,
        round: state.round,
        to: message.requester,
        seqs: payloads.map((payload) => payload.seq),
      });
    }
    const response: BackfillResponseMessage = {
      kind: 'backfill-response',
      round: state.round,
      view: state.fromView,
      responder: this.id,
      payloads,
    };
    this.transport.send(this.id, message.requester, response);
  }

  private receiveBackfillResponse(
    message: BackfillResponseMessage,
    from: NodeId,
  ): void {
    const state = this.switchState;
    if (state === null) {
      this.events.push({ type: 'rejected', reason: 'backfill-no-round' });
      return;
    }
    if (message.round !== state.round || message.view !== state.fromView) {
      this.events.push({ type: 'rejected', reason: 'backfill-stale-round' });
      return;
    }
    if (from !== message.responder || from === this.id) {
      this.events.push({ type: 'rejected', reason: 'backfill-spoof' });
      return;
    }
    if (!state.survivors.includes(from)) {
      this.events.push({ type: 'rejected', reason: 'backfill-non-survivor' });
      return;
    }
    if (state.union === null) {
      this.events.push({ type: 'rejected', reason: 'backfill-before-union' });
      return;
    }
    if (this.status !== 'switching') return;

    const bySeq = new Map<number, SealedEntry>();
    for (const entry of state.union) bySeq.set(entry.seq, entry);

    const applied: number[] = [];
    for (const payload of message.payloads) {
      if (!state.pending.has(payload.seq)) continue;
      if (payload.view !== state.fromView) continue;
      const entry = bySeq.get(payload.seq);
      if (entry === undefined) continue;
      const digest = digestPayload(payload.payload);
      if (digest !== entry.digest) {
        this.events.push({
          type: 'conflict',
          view: state.fromView,
          seq: payload.seq,
        });
        continue;
      }
      if (!this.adapter.membersOf(state.fromView).includes(payload.sender)) {
        this.events.push({ type: 'rejected', reason: 'backfill-bad-sender' });
        continue;
      }
      state.backfilled.set(payload.seq, { message: payload, digest });
      state.pending.delete(payload.seq);
      applied.push(payload.seq);
    }
    if (applied.length > 0) {
      this.events.push({
        type: 'backfill-applied',
        view: state.fromView,
        round: state.round,
        from,
        seqs: applied.sort((a, b) => a - b),
      });
    }
    if (state.pending.size === 0) this.finalizeSeal();
  }

  private finalizeSeal(): void {
    const state = this.switchState;
    if (state === null || state.union === null || state.ackSent) return;
    if (state.pending.size > 0) return;

    // Deliver every not-yet-delivered union payload in ascending order.
    for (const entry of state.union) {
      if (this.deliveredSet.has(entry.seq)) continue;
      const held =
        state.frozen.get(entry.seq) ?? state.backfilled.get(entry.seq);
      if (held === undefined) {
        this.failRound(`union seq ${entry.seq} is not locally available`);
        return;
      }
      this.deliver(held, true);
    }

    const unionRows = state.union.map((entry) => ({
      view: state.fromView,
      seq: entry.seq,
      digest: entry.digest,
    }));
    const result: SealedViewResult = Object.freeze({
      view: state.fromView,
      round: state.round,
      deliveredSeqs: Object.freeze(state.union.map((entry) => entry.seq)),
      lostSeqs: Object.freeze([...(state.lost ?? [])]),
      digest: sealDigest(state.fromView, state.union, state.lost ?? []),
    });
    state.sealed = result;
    state.ackSent = true;
    this.status = 'sealed';
    this.events.push({
      type: 'sealed',
      view: result.view,
      round: result.round,
      seqs: result.deliveredSeqs,
      lost: result.lostSeqs,
      digest: result.digest,
    });
    const ack: SealAckMessage = {
      kind: 'seal-ack',
      round: state.round,
      view: state.fromView,
      node: this.id,
      prefixSeq: unionPrefixSeq(state.union),
      tailDigest: digestDelivery(unionRows),
      unionDigest: state.unionDigest as string,
      deliveredCount: state.union.length,
    };
    this.transport.send(this.id, MANAGER_ID, ack);
  }

  private failRound(reason: string): void {
    const state = this.switchState;
    if (state === null) return;
    this.status = 'halted';
    this.events.push({ type: 'rejected', reason });
    this.transport.send(this.id, MANAGER_ID, {
      kind: 'round-failed',
      round: state.round,
      view: state.fromView,
      node: this.id,
      reason,
    });
  }

  // -------------------------------------------------------------- open/abort

  private receiveOpenView(message: OpenViewMessage): void {
    const state = this.switchState;
    if (state === null || state.sealed === null || this.status !== 'sealed') {
      this.events.push({ type: 'rejected', reason: 'open-no-sealed-round' });
      return;
    }
    if (
      message.round !== state.round ||
      message.fromView !== state.fromView ||
      message.newView !== state.newView
    ) {
      // A response from an older round must never open a newer one.
      this.events.push({ type: 'rejected', reason: 'open-stale-round' });
      return;
    }
    if (message.sealedDigest !== state.sealed.digest) {
      this.events.push({ type: 'rejected', reason: 'open-digest-mismatch' });
      return;
    }
    this.sealedHistory.set(state.fromView, state.sealed);
    const newView = state.newView;
    const round = state.round;
    const fromView = state.fromView;
    this.view = newView;
    this.status = 'normal';
    this.inventory = new Map();
    this.deliveredOrder = [];
    this.deliveredSet = new Set();
    this.nextDeliverySeq = 1;
    this.switchState = null;
    this.events.push({ type: 'opened', fromView, newView, round });
  }

  private receiveAbort(message: RoundAbortMessage): void {
    const state = this.switchState;
    if (
      state === null ||
      message.round !== state.round ||
      message.view !== state.fromView
    ) {
      this.events.push({ type: 'rejected', reason: 'abort-stale-round' });
      return;
    }
    if (this.status !== 'switching' && this.status !== 'sealed') {
      this.events.push({ type: 'rejected', reason: 'abort-unexpected' });
      return;
    }
    this.status = 'halted';
    this.events.push({
      type: 'round-aborted',
      view: state.fromView,
      round: state.round,
      reason: message.reason,
    });
  }

  // ------------------------------------------------------------- snapshots

  snapshot(): SurvivorSnapshot {
    const state = this.switchState;
    return {
      id: this.id,
      view: this.view,
      status: this.status,
      inventory: [...this.inventory].map(([seq, held]) => [
        seq,
        held.message,
        held.digest,
      ]),
      deliveredOrder: this.deliveredOrder.slice(),
      sealedHistory: [...this.sealedHistory],
      lastRoundSeen: [...this.lastRoundSeen],
      switchState:
        state === null
          ? null
          : {
              round: state.round,
              fromView: state.fromView,
              newView: state.newView,
              survivors: state.survivors,
              highWater: state.highWater,
              frozen: [...state.frozen].map(([seq, held]) => [
                seq,
                held.message,
                held.digest,
              ]),
              peerManifests: [...state.peerManifests],
              union: state.union,
              unionDigest: state.unionDigest,
              lost: state.lost,
              pending: [...state.pending],
              backfilled: [...state.backfilled].map(([seq, held]) => [
                seq,
                held.message,
                held.digest,
              ]),
              sealed: state.sealed,
              ackSent: state.ackSent,
            },
    };
  }

  static restore(
    options: SurvivorOptions,
    snapshot: SurvivorSnapshot,
  ): Survivor {
    const node = new Survivor({ ...options, view: snapshot.view });
    node.status = snapshot.status;
    node.inventory = new Map(
      snapshot.inventory.map(([seq, message, digest]) => [
        seq,
        { message, digest },
      ]),
    );
    node.deliveredOrder = [...snapshot.deliveredOrder];
    node.deliveredSet = new Set(snapshot.deliveredOrder);
    node.nextDeliverySeq =
      node.deliveredOrder.length === 0
        ? 1
        : Math.max(...node.deliveredOrder) + 1;
    node.sealedHistory = new Map(snapshot.sealedHistory);
    node.lastRoundSeen = new Map(snapshot.lastRoundSeen);
    const state = snapshot.switchState;
    node.switchState =
      state === null
        ? null
        : {
            round: state.round,
            fromView: state.fromView,
            newView: state.newView,
            survivors: state.survivors,
            highWater: state.highWater,
            frozen: new Map(
              state.frozen.map(([seq, message, digest]) => [
                seq,
                { message, digest },
              ]),
            ),
            peerManifests: new Map(state.peerManifests),
            union: state.union,
            unionDigest: state.unionDigest,
            lost: state.lost,
            pending: new Set(state.pending),
            backfilled: new Map(
              state.backfilled.map(([seq, message, digest]) => [
                seq,
                { message, digest },
              ]),
            ),
            sealed: state.sealed,
            ackSent: state.ackSent,
          };
    return node;
  }

  /** Stop receiving from the transport and halt (simulates a crash). */
  detach(): void {
    this.transport.unregister(this.id);
    this.status = 'halted';
  }
}
