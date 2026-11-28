/**
 * Turn-based reentrant Actor runtime.
 *
 * Lifecycle of one inbound call:
 *
 *   receive(request)
 *     -> activation (load state / reuse live instance / reject stale generation)
 *     -> scheduler.acquire(...)        // queue or re-enter
 *     -> turn #n starts, handler runs with a bound context
 *     -> ctx.call(other)               // commit turn -> persist -> suspend
 *        ... downstream calls run on the same chain, may re-enter this actor ...
 *     -> reply returns -> scheduler.acquireResume() -> turn #n+1 starts
 *     -> handler returns -> final commit -> reply envelope
 *
 * Every awaited actor call is therefore a full turn boundary: committed
 * mutations are visible to descendants and to later foreign chains, while a
 * handler failure after a resume can never roll back already committed turns.
 */

import { ContextImpl, type TurnBinding } from './context.ts';
import {
  ActorBusyError,
  ActorRuntimeError,
  CancelledError,
  StaleReplyError,
  StateConflictError,
  TurnEndedError,
} from './errors.ts';
import { ActorCellScheduler, type Segment, type Turn } from './scheduler.ts';
import type {
  ActorHandler,
  ActorId,
  ActorReply,
  ActorRequest,
  ActorTransport,
  CallId,
  ChainId,
  EventSink,
  InvocationHandle,
  PersistedState,
  RuntimeEvent,
  StateStore,
} from './types.ts';

interface Instance<S> {
  generation: number;
  state: S;
  version: number;
  scheduler: ActorCellScheduler;
}

interface SegmentImpl<S> extends Segment {
  instance: Instance<S>;
  context: ContextImpl<S>;
  /** Latest binding, invalidated (live=false) the moment the turn ends. */
  binding: TurnBinding<S> | null;
  resolveReply: (reply: ActorReply) => void;
  settled: boolean;
  cancelReason: string | null;
  /** Outbound calls this segment currently awaits. */
  pendingOutbound: Set<CallId>;
}

interface ChainRecord {
  cancelled: boolean;
  reason: string | null;
  segments: Set<SegmentImpl<any>>;
}

interface CallNode {
  callId: CallId;
  chainId: ChainId;
  parentCallId: CallId | null;
  target: ActorId;
  aborted: boolean;
}

/**
 * Controllable await point for an outbound call. The transport promise feeds
 * the gate, but cancellation can settle it first; a late transport result is
 * then dropped as stale.
 */
interface OutboundGate {
  segment: SegmentImpl<any>;
  settled: boolean;
  promise: Promise<ActorReply>;
  resolve: (reply: ActorReply) => void;
  reject: (error: Error) => void;
}

let segmentSeq = 0;
const newSegmentId = (): string => `seg-${++segmentSeq}`;
let callSeq = 0;
const newCallId = (): string => `call-${++callSeq}`;
let chainSeq = 0;
const newChainId = (): string => `chain-${++chainSeq}`;

export interface RuntimeOptions<S> {
  store: StateStore<S>;
  transport: ActorTransport;
  handlers: Record<ActorId, ActorHandler<S>>;
  initialState: (actorId: ActorId) => S;
  eventSink?: EventSink;
  /** Optional automatic unload delay after an actor becomes idle (ms). */
  idleUnloadDelayMs?: number;
}

export class ActorRuntime<S> {
  private readonly instances = new Map<ActorId, Instance<S>>();
  private readonly chains = new Map<ChainId, ChainRecord>();
  /** callId -> node, for ancestry tests and cancellation propagation. */
  private readonly callNodes = new Map<CallId, CallNode>();
  /** callId -> controllable gate for the segment awaiting the reply. */
  private readonly outboundGates = new Map<CallId, OutboundGate>();
  private readonly idleTimers = new Map<ActorId, ReturnType<typeof setTimeout>>();
  private readonly idleDelayMs: number;
  private readonly generationCounter = new Map<ActorId, number>();
  private readonly opts: RuntimeOptions<S>;

  constructor(opts: RuntimeOptions<S>) {
    this.opts = opts;
    this.idleDelayMs = opts.idleUnloadDelayMs ?? 0;
  }

  // ---------------------------------------------------------------- public

  /**
   * Entry point used by the injected transport for every inbound request,
   * including nested calls on an existing chain.
   */
  async receive(request: ActorRequest): Promise<ActorReply> {
    return await this.runInbound(request);
  }

  /** Start a top-level invocation: a fresh chain rooted at `target`. */
  invoke<T = unknown>(target: ActorId, payload: unknown): InvocationHandle<T> {
    const chainId = newChainId();
    const callId = newCallId();
    this.chains.set(chainId, {
      cancelled: false,
      reason: null,
      segments: new Set(),
    });
    this.callNodes.set(callId, {
      callId,
      chainId,
      parentCallId: null,
      target,
      aborted: false,
    });
    const request: ActorRequest = {
      chainId,
      callId,
      parentCallId: null,
      target,
      payload,
      senderGeneration: -1,
    };
    const promise = this.runInbound(request).then((reply) => {
      if (!reply.ok) throw this.toError(reply.error);
      return reply.value as T;
    });
    return {
      chainId,
      callId,
      promise,
      cancel: (reason = 'cancelled by caller'): void =>
        this.cancelChain(chainId, reason),
    };
  }

  /**
   * Cancel a whole call chain.
   *  - queued calls that never entered are removed and rejected;
   *  - suspended segments' awaited calls reject immediately with
   *    {@link CancelledError} and the segments unwind;
   *  - replies arriving afterwards are dropped as stale and cannot revive
   *    segments whose promises have already settled.
   */
  cancelChain(chainId: ChainId, reason = 'cancelled'): void {
    const chain = this.chains.get(chainId);
    if (!chain || chain.cancelled) return;
    chain.cancelled = true;
    chain.reason = reason;
    this.emit({ type: 'chain-cancelled', chainId, reason });

    // Abort every call node: requests not yet entered fail at the receive gate.
    for (const node of this.callNodes.values()) {
      if (node.chainId === chainId) node.aborted = true;
    }

    // Remove queued waiters belonging to this chain.
    for (const inst of this.instances.values()) {
      inst.scheduler.purgeCancelledWaiters(
        reason,
        (r) => new CancelledError(r),
      );
    }

    // Reject the outbound awaits of suspended segments on this chain.
    for (const seg of [...chain.segments]) {
      seg.cancelReason = reason;
      if (seg.settled) continue;
      for (const callId of seg.pendingOutbound) {
        const gate = this.outboundGates.get(callId);
        if (gate && !gate.settled) {
          gate.settled = true;
          gate.reject(new CancelledError(reason));
        }
        const node = this.callNodes.get(callId);
        this.emit({
          type: 'call-removed',
          actorId: node?.target ?? seg.actorId,
          chainId,
          callId,
          reason,
        });
      }
      seg.instance.scheduler.cancelSuspension(seg.id);
    }
  }

  /**
   * Persist and unload an idle actor. Its next call reactivates a NEW
   * generation; replies stamped by the old instance are rejected so they can
   * never mutate the new one.
   */
  async deactivate(actorId: ActorId): Promise<void> {
    const inst = this.instances.get(actorId);
    if (!inst) return;
    if (!inst.scheduler.isIdle) {
      throw new ActorRuntimeError(
        `Cannot deactivate "${actorId}": actor is not idle ` +
          `(${JSON.stringify(inst.scheduler.debugState())}).`,
      );
    }
    const timer = this.idleTimers.get(actorId);
    if (timer) clearTimeout(timer);
    this.idleTimers.delete(actorId);
    // Only write when the in-memory instance is ahead of the last durable
    // snapshot (e.g. an actor whose only turn made no changes is already
    // fully persisted); this keeps version numbers free of no-op saves.
    const persisted = await this.opts.store.load(actorId);
    if (!persisted || persisted.version < inst.version) {
      await this.opts.store.save(actorId, inst.state, inst.version);
    }
    this.instances.delete(actorId);
    this.emit({
      type: 'actor-deactivated',
      actorId,
      generation: inst.generation,
      version: inst.version,
    });
  }

  /** Number of live (loaded) actor instances. */
  get liveActorCount(): number {
    return this.instances.size;
  }

  /** Test/diagnostics hook. */
  debugActor(actorId: ActorId): unknown {
    const inst = this.instances.get(actorId);
    return inst
      ? {
          generation: inst.generation,
          version: inst.version,
          scheduler: inst.scheduler.debugState(),
        }
      : null;
  }

  // ------------------------------------------------------------- inbound

  private async runInbound(request: ActorRequest): Promise<ActorReply> {
    const node = this.callNodes.get(request.callId);
    const { chainId } = request;
    const chain = this.chains.get(chainId);

    // Cancelled / aborted before entry: the call never starts a segment.
    if (chain?.cancelled || node?.aborted) {
      const reason = chain?.reason ?? 'aborted before entry';
      this.emit({
        type: 'call-removed',
        actorId: request.target,
        chainId,
        callId: request.callId,
        reason,
      });
      return this.errorReply(request, new CancelledError(reason));
    }

    const inst = await this.activate(request.target);

    let resolveReply!: (reply: ActorReply) => void;
    const replyPromise = new Promise<ActorReply>(
      (resolve) => (resolveReply = resolve),
    );

    const context = new ContextImpl<S>(
      request.target,
      chainId,
      request.callId,
      inst.generation,
      () => this.chains.get(chainId)?.cancelled ?? false,
      (target, payload) => this.dispatchOutbound(segment, target, payload),
    );

    const segment: SegmentImpl<S> = {
      id: newSegmentId(),
      actorId: request.target,
      chainId,
      callId: request.callId,
      parentCallId: request.parentCallId,
      generation: inst.generation,
      instance: inst,
      context,
      binding: null,
      resolveReply,
      settled: false,
      cancelReason: null,
      pendingOutbound: new Set(),
      isCancelled: () => this.chains.get(chainId)?.cancelled ?? false,
    };
    chain?.segments.add(segment);

    void this.driveSegment(segment, request, inst);
    return await replyPromise;
  }

  private async driveSegment(
    segment: SegmentImpl<S>,
    request: ActorRequest,
    inst: Instance<S>,
  ): Promise<void> {
    const handler = this.opts.handlers[request.target];
    if (!handler) {
      this.finishWithError(
        segment,
        new ActorRuntimeError(
          `No handler registered for actor "${request.target}".`,
        ),
      );
      this.afterSettle(segment);
      return;
    }

    try {
      const decision = inst.scheduler.wouldQueue(segment, (s, susp) =>
        this.isDescendantOf(s, susp),
      );
      if (decision.queues) {
        this.emit({
          type: 'call-queued',
          actorId: segment.actorId,
          chainId: segment.chainId,
          callId: segment.callId,
          reentrant: decision.reentrant,
        });
      }
      const queuedBefore = inst.scheduler.debugState().queued.length;
      const turn = await inst.scheduler.acquire(segment, (s, susp) =>
        this.isDescendantOf(s, susp),
      );
      if (segment.isCancelled()) {
        inst.scheduler.release((s, susp) => this.isDescendantOf(s, susp));
        throw new CancelledError(segment.cancelReason ?? 'chain cancelled');
      }
      this.startTurn(segment, turn, queuedBefore);

      const result = await handler(request.payload, segment.context);

      await this.commitTurn(segment, /*final*/ true);
      this.settleOk(segment, result);
    } catch (err) {
      this.handleSegmentError(segment, err);
    } finally {
      this.afterSettle(segment);
    }
  }

  // ----------------------------------------------------------- turn flow

  private startTurn(
    segment: SegmentImpl<S>,
    turn: Turn,
    queuedBefore: number,
  ): void {
    const inst = segment.instance;
    const binding: TurnBinding<S> = {
      turn,
      working: structuredClone(inst.state),
      dirty: false,
      live: true,
    };
    segment.binding = binding;
    segment.context.bindTurn(binding);
    this.emit({
      type: 'turn-start',
      actorId: segment.actorId,
      chainId: segment.chainId,
      callId: segment.callId,
      turnSeq: turn.seq,
      generation: inst.generation,
      queuedBefore,
    });
  }

  /**
   * Commit the working copy of the current turn back into the instance and,
   * when dirty, persist it through the injected store. Committed turns are
   * durable boundaries: later failures never undo them.
   */
  private async commitTurn(
    segment: SegmentImpl<S>,
    final: boolean,
  ): Promise<void> {
    const binding = segment.binding;
    const inst = segment.instance;
    if (!binding || !binding.live) {
      throw new ActorRuntimeError('internal: commit on an ended turn');
    }
    const turnSeq = binding.turn.seq;
    if (binding.dirty) {
      const persisted = await this.opts.store.save(
        segment.actorId,
        binding.working,
        inst.version,
      );
      if (persisted.version <= inst.version) {
        throw new StateConflictError(
          segment.actorId,
          inst.version,
          persisted.version,
        );
      }
      inst.state = persisted.state;
      inst.version = persisted.version;
    } else {
      inst.state = binding.working;
    }
    binding.live = false;
    segment.binding = null;
    segment.context.bindTurn(null);
    this.emit({
      type: 'turn-committed',
      actorId: segment.actorId,
      turnSeq,
      generation: inst.generation,
      version: inst.version,
      chainId: segment.chainId,
      callId: segment.callId,
      dirty: binding.dirty,
    });
    inst.scheduler.release((s, susp) => this.isDescendantOf(s, susp));
    if (final) this.scheduleIdleCheck(segment.actorId);
  }

  /**
   * ctx.call path: register suspension, commit the turn, send the outbound
   * request through the transport gate, then on reply re-acquire a brand new
   * turn before the handler's await resolves.
   */
  private async dispatchOutbound(
    segment: SegmentImpl<S>,
    target: ActorId,
    payload: unknown,
  ): Promise<unknown> {
    const inst = segment.instance;
    const binding = segment.binding;
    if (!binding || !binding.live) {
      throw new ActorRuntimeError('internal: outbound call outside a live turn');
    }
    const outboundCallId = newCallId();
    this.callNodes.set(outboundCallId, {
      callId: outboundCallId,
      chainId: segment.chainId,
      parentCallId: segment.callId,
      target,
      aborted: false,
    });
    segment.pendingOutbound.add(outboundCallId);

    // 1. Suspension first, then commit: when the lock is released the
    //    reentry policy is already in effect.
    const suspendedTurnSeq = binding.turn.seq;
    inst.scheduler.suspend(segment, outboundCallId);
    await this.commitTurn(segment, /*final*/ false);
    inst.scheduler.flush((s, susp) => this.isDescendantOf(s, susp));
    this.emit({
      type: 'segment-suspended',
      actorId: segment.actorId,
      turnSeq: suspendedTurnSeq,
      chainId: segment.chainId,
      callId: segment.callId,
      downstreamCallId: outboundCallId,
      target,
    });

    const request: ActorRequest = {
      chainId: segment.chainId,
      callId: outboundCallId,
      parentCallId: segment.callId,
      target,
      payload,
      senderGeneration: inst.generation,
    };

    // 2. Controllable gate: cancellation may settle it before the transport.
    let resolveGate!: (reply: ActorReply) => void;
    let rejectGate!: (error: Error) => void;
    const gatePromise = new Promise<ActorReply>((resolve, reject) => {
      resolveGate = resolve;
      rejectGate = reject;
    });
    const gate: OutboundGate = {
      segment,
      settled: false,
      promise: gatePromise,
      resolve: resolveGate,
      reject: rejectGate,
    };
    this.outboundGates.set(outboundCallId, gate);

    void this.opts.transport
      .deliver(request)
      .then(
        (reply) => {
          if (gate.settled) {
            this.emit({
              type: 'reply-dropped-stale',
              callId: outboundCallId,
              reason: 'segment already ended (cancelled)',
            });
            return;
          }
          gate.settled = true;
          gate.resolve(reply);
        },
        (err: unknown) => {
          if (gate.settled) return;
          gate.settled = true;
          gate.resolve(
            this.errorReply(
              request,
              err instanceof Error ? err : new Error(String(err)),
            ),
          );
        },
      );

    let reply: ActorReply;
    try {
      reply = await gate.promise;
    } finally {
      this.outboundGates.delete(outboundCallId);
      segment.pendingOutbound.delete(outboundCallId);
    }

    // 3. Late reply after the segment already settled (defensive; gate covers
    //    the normal cancellation race).
    if (segment.settled) {
      this.emit({
        type: 'reply-dropped-stale',
        callId: outboundCallId,
        reason: 'segment already ended',
      });
      throw new StaleReplyError(
        `Reply for call ${outboundCallId} arrived after segment ${segment.id} ended.`,
      );
    }
    // Generation guard: the instance must still be the one that sent the call.
    if (
      segment.generation !== inst.generation ||
      !this.instances.has(segment.actorId)
    ) {
      this.emit({
        type: 'reply-dropped-stale',
        callId: outboundCallId,
        reason: 'actor generation changed (deactivate/reactivate)',
      });
      throw new StaleReplyError(
        `Reply for call ${outboundCallId} belongs to generation ${segment.generation}, ` +
          `current generation is ${inst.generation}.`,
      );
    }

    // 4. Re-acquire a NEW turn. Original holders resume ahead of foreign queues.
    const turn = await inst.scheduler.acquireResume(segment);
    if (segment.isCancelled()) {
      inst.scheduler.release((s, susp) => this.isDescendantOf(s, susp));
      throw new CancelledError(segment.cancelReason ?? 'chain cancelled');
    }
    this.startTurn(segment, turn, 0);
    this.emit({
      type: 'segment-resumed',
      actorId: segment.actorId,
      newTurnSeq: turn.seq,
      chainId: segment.chainId,
      callId: segment.callId,
      generation: inst.generation,
    });

    if (!reply.ok) throw this.toError(reply.error);
    return reply.value;
  }

  // ------------------------------------------------------------- errors

  private handleSegmentError(segment: SegmentImpl<S>, err: unknown): void {
    if (segment.settled) return;
    const error = err instanceof Error ? err : new Error(String(err));
    // A turn may still be held when the handler throws: invalidate it without
    // persisting the uncommitted working copy.
    const binding = segment.binding;
    if (binding?.live) {
      binding.live = false;
      segment.binding = null;
      segment.context.bindTurn(null);
      segment.instance.scheduler.release((s, susp) =>
        this.isDescendantOf(s, susp),
      );
    }
    if (error instanceof CancelledError && segment.cancelReason) {
      error.message = `Cancelled: ${segment.cancelReason}`;
    }
    this.finishWithError(segment, error);
  }

  private settleOk(segment: SegmentImpl<S>, value: unknown): void {
    if (segment.settled) return;
    segment.settled = true;
    const inst = segment.instance;
    const reply: ActorReply = {
      callId: segment.callId,
      chainId: segment.chainId,
      ok: true,
      value,
      generation: inst.generation,
      stateVersion: inst.version,
    };
    this.emit({
      type: 'reply-delivered',
      actorId: segment.actorId,
      callId: segment.callId,
      generation: inst.generation,
      stateVersion: inst.version,
      ok: true,
    });
    this.emit({
      type: 'segment-completed',
      actorId: segment.actorId,
      chainId: segment.chainId,
      callId: segment.callId,
      generation: inst.generation,
    });
    segment.resolveReply(reply);
  }

  private finishWithError(segment: SegmentImpl<S>, error: Error): void {
    if (segment.settled) return;
    segment.settled = true;
    const inst = segment.instance;
    const reply: ActorReply = {
      callId: segment.callId,
      chainId: segment.chainId,
      ok: false,
      error: { name: error.name, message: error.message },
      generation: inst.generation,
      stateVersion: inst.version,
    };
    this.emit({
      type: 'reply-delivered',
      actorId: segment.actorId,
      callId: segment.callId,
      generation: inst.generation,
      stateVersion: inst.version,
      ok: false,
    });
    this.emit({
      type: 'segment-failed',
      actorId: segment.actorId,
      chainId: segment.chainId,
      callId: segment.callId,
      generation: inst.generation,
      errorName: error.name,
    });
    segment.resolveReply(reply);
  }

  private afterSettle(segment: SegmentImpl<S>): void {
    segment.context.close();
    this.chains.get(segment.chainId)?.segments.delete(segment);
    this.scheduleIdleCheck(segment.actorId);
  }

  // -------------------------------------------------------- activation

  private async activate(actorId: ActorId): Promise<Instance<S>> {
    const existing = this.instances.get(actorId);
    if (existing) return existing;

    const persisted = await this.opts.store.load(actorId);
    const state: S = persisted
      ? persisted.state
      : this.opts.initialState(actorId);
    const version = persisted ? persisted.version : 0;
    const generation = this.nextGeneration(actorId);
    const inst: Instance<S> = {
      generation,
      state,
      version,
      scheduler: new ActorCellScheduler(actorId, generation),
    };
    this.instances.set(actorId, inst);
    this.emit({
      type: 'actor-activated',
      actorId,
      generation,
      version,
    });
    return inst;
  }

  private nextGeneration(actorId: ActorId): number {
    const next = (this.generationCounter.get(actorId) ?? 0) + 1;
    this.generationCounter.set(actorId, next);
    return next;
  }

  // ------------------------------------------------------------ ancestry

  /**
   * A segment may re-enter a suspended actor iff it runs on the same chain
   * AND its call is a descendant of the outbound call the holder awaits.
   */
  private isDescendantOf(
    segment: Segment,
    suspension: { chainId: ChainId; downstreamCallId: CallId },
  ): boolean {
    if (segment.chainId !== suspension.chainId) return false;
    let cursor: CallId | null = segment.parentCallId;
    const guard = new Set<CallId>();
    while (cursor !== null) {
      if (cursor === suspension.downstreamCallId) return true;
      if (guard.has(cursor)) return false;
      guard.add(cursor);
      const node = this.callNodes.get(cursor);
      if (!node) return false;
      cursor = node.parentCallId;
    }
    return false;
  }

  // ------------------------------------------------------------- helpers

  private scheduleIdleCheck(actorId: ActorId): void {
    const inst = this.instances.get(actorId);
    if (!inst || this.idleDelayMs <= 0) return;
    if (this.idleTimers.has(actorId)) return;
    const timer = setTimeout(() => {
      this.idleTimers.delete(actorId);
      const current = this.instances.get(actorId);
      if (current && current.scheduler.isIdle) {
        void this.deactivate(actorId).catch(() => undefined);
      }
    }, this.idleDelayMs);
    timer.unref?.();
    this.idleTimers.set(actorId, timer);
  }

  private errorReply(request: ActorRequest, error: Error): ActorReply {
    const inst = this.instances.get(request.target);
    return {
      callId: request.callId,
      chainId: request.chainId,
      ok: false,
      error: { name: error.name, message: error.message },
      generation: inst?.generation ?? -1,
      stateVersion: inst?.version ?? -1,
    };
  }

  private toError(replyError: ActorReply['error']): Error {
    if (!replyError) return new ActorRuntimeError('unknown remote failure');
    // Reconstruct the concrete runtime error class so `instanceof` keeps
    // working after the request/reply envelope crossing.
    const ctor = this.errorCtors[replyError.name];
    if (ctor) return ctor(replyError.message);
    const err = new Error(replyError.message);
    err.name = replyError.name;
    return err;
  }

  private readonly errorCtors: Record<string, (message: string) => Error> = {
    CancelledError: (m) => new CancelledError(m.replace(/^Cancelled:\s*/, '')),
    TurnEndedError: (m) => new TurnEndedError('-', -1, m),
    StaleReplyError: (m) => new StaleReplyError(m),
    StateConflictError: (m) => new StateConflictError('-', -1, -1, m),
    ActorBusyError: (m) => new ActorBusyError('-', m),
    ActorRuntimeError: (m) => new ActorRuntimeError(m),
  };

  private emit(event: RuntimeEvent): void {
    try {
      this.opts.eventSink?.(event);
    } catch {
      // Event sinks must never break the runtime.
    }
  }
}

export type { PersistedState };
