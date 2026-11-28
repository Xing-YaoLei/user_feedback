/**
 * Public type surface of the turn-based Actor runtime.
 *
 * The runtime owns scheduling, turn boundaries, call-chain re-entry and
 * generation tracking. It deliberately does NOT own:
 *  - persistence: the caller injects a {@link StateStore};
 *  - transport: the caller injects a {@link ActorTransport}.
 */

export type ActorId = string;

/** Opaque identifier of a top-level invocation / call chain. */
export type ChainId = string;

/** Identifier of one logical call on a call chain. */
export type CallId = string;

/**
 * Snapshot envelope stored by the runtime.
 * Version 0 means "actor never persisted anything yet".
 */
export interface PersistedState<S> {
  version: number;
  state: S;
}

/**
 * Persistence port, implemented by the caller.
 * `save` performs optimistic concurrency control: it must reject when
 * `expectedVersion` no longer matches the stored version.
 */
export interface StateStore<S> {
  load(actorId: ActorId): Promise<PersistedState<S> | null>;
  save(
    actorId: ActorId,
    state: S,
    expectedVersion: number,
  ): Promise<PersistedState<S>>;
}

/** Request envelope travelling along a call chain. */
export interface ActorRequest {
  /** Chain this request belongs to. All nested calls share the same chain id. */
  chainId: ChainId;
  /** Unique id of this call. */
  callId: CallId;
  /** Call id of the direct parent call (null for a chain root). */
  parentCallId: CallId | null;
  /** Actor the call is addressed to. */
  target: ActorId;
  payload: unknown;
  /**
   * Generation of the *sending* actor instance at send time.
   * The receiver stamps its own generation onto the reply so the caller can
   * prove which instance produced it.
   */
  senderGeneration: number;
}

/** Reply envelope travelling back along a call chain. */
export interface ActorReply {
  callId: CallId;
  chainId: ChainId;
  ok: boolean;
  value?: unknown;
  error?: { name: string; message: string };
  /** Generation of the actor instance that produced this reply. */
  generation: number;
  /** State version of that instance at reply time. */
  stateVersion: number;
}

/**
 * Transport port, implemented by the caller. The implementation must deliver
 * the request to `runtime.receive(...)` (locally or over the wire) and route
 * the produced reply back; the runtime itself never touches sockets.
 */
export interface ActorTransport {
  deliver(request: ActorRequest): Promise<ActorReply>;
}

/**
 * Handler context. One context object is handed to a segment. Every turn
 * boundary invalidates state access on the previous turn; the context object
 * itself remains valid and transparently attaches to the segment's new turn
 * after an awaited actor call resumes.
 */
export interface ActorContext<S> {
  readonly actorId: ActorId;
  readonly chainId: ChainId;
  readonly callId: CallId;
  /** Generation of the instance running this segment. */
  readonly generation: number;
  /** Monotonic sequence number of the currently held turn (1-based). */
  readonly turnSeq: number;

  /** Read the in-turn working state. Throws once the turn has ended. */
  getState(): S;
  /** Mutate the in-turn working state. Throws once the turn has ended. */
  setState(next: S): void;
  /** Patch-merge helper; throws once the turn has ended. */
  patchState(patch: Partial<S>): void;

  /**
   * Invoke another actor. This commits the current turn (durably persisting
   * any dirty working state), suspends the segment and releases state access.
   * When the reply returns the scheduler grants a NEW turn before the awaited
   * promise resolves, so state access afterwards sees the committed snapshot.
   */
  call<T>(target: ActorId, payload: unknown): Promise<T>;

  /** Cooperative cancellation flag propagated from the chain root. */
  readonly cancelled: boolean;
  /** Throws {@link CancelledError} if the chain has been cancelled. */
  throwIfCancelled(): void;
}

/** Handler factory registered per logical actor id. */
export type ActorHandler<S> = (
  payload: unknown,
  ctx: ActorContext<S>,
) => Promise<unknown> | unknown;

/** Handle returned for a top-level invocation. */
export interface InvocationHandle<T> {
  readonly chainId: ChainId;
  readonly callId: CallId;
  promise: Promise<T>;
  /**
   * Cancel the whole chain: removes calls that never entered, propagates an
   * abort signal to every running descendant, and makes late replies no-ops.
   */
  cancel(reason?: string): void;
}

/**
 * Observability event stream. The runtime emits exactly these events, in the
 * order things happen, which makes turn boundaries and reply attribution
 * testable without reaching into runtime internals.
 */
export type RuntimeEvent =
  | {
      type: 'actor-activated';
      actorId: ActorId;
      generation: number;
      version: number;
    }
  | {
      type: 'turn-start';
      actorId: ActorId;
      chainId: ChainId;
      callId: CallId;
      turnSeq: number;
      generation: number;
      /** Waiters queued ahead before this turn was granted. */
      queuedBefore: number;
    }
  | {
      type: 'turn-committed';
      actorId: ActorId;
      turnSeq: number;
      generation: number;
      version: number;
      chainId: ChainId;
      callId: CallId;
      dirty: boolean;
    }
  | {
      type: 'segment-suspended';
      actorId: ActorId;
      turnSeq: number;
      chainId: ChainId;
      callId: CallId;
      downstreamCallId: CallId;
      target: ActorId;
    }
  | {
      type: 'segment-resumed';
      actorId: ActorId;
      newTurnSeq: number;
      chainId: ChainId;
      callId: CallId;
      generation: number;
    }
  | {
      type: 'call-queued';
      actorId: ActorId;
      chainId: ChainId;
      callId: CallId;
      reentrant: boolean;
    }
  | {
      type: 'call-removed';
      actorId: ActorId;
      chainId: ChainId;
      callId: CallId;
      reason: string;
    }
  | {
      type: 'call-rejected-busy';
      actorId: ActorId;
      chainId: ChainId;
      callId: CallId;
    }
  | {
      type: 'reply-delivered';
      actorId: ActorId;
      callId: CallId;
      generation: number;
      stateVersion: number;
      ok: boolean;
    }
  | {
      type: 'reply-dropped-stale';
      callId: CallId;
      reason: string;
    }
  | {
      type: 'segment-completed';
      actorId: ActorId;
      chainId: ChainId;
      callId: CallId;
      generation: number;
    }
  | {
      type: 'segment-failed';
      actorId: ActorId;
      chainId: ChainId;
      callId: CallId;
      generation: number;
      errorName: string;
    }
  | {
      type: 'chain-cancelled';
      chainId: ChainId;
      reason: string;
    }
  | {
      type: 'actor-deactivated';
      actorId: ActorId;
      generation: number;
      version: number;
    };

export type EventSink = (event: RuntimeEvent) => void;
