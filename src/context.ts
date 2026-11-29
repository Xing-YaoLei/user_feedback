import { CancelledError, TurnEndedError } from './errors.ts';
import type { ActorContext, ActorId, ChainId } from './types.ts';
import type { Turn } from './scheduler.ts';

/**
 * Internal view of a turn the context can bind to. The runtime swaps the
 * bound turn at every suspension/resumption boundary; state access is only
 * legal while the bound turn is still live.
 */
export interface TurnBinding<S> {
  turn: Turn;
  working: S;
  dirty: boolean;
  live: boolean;
}

/**
 * Handler-facing context. A single context instance follows one segment
 * across all of its turns; {@link bindTurn} re-attaches it after each
 * awaited actor call.
 */
export class ContextImpl<S> implements ActorContext<S> {
  private binding: TurnBinding<S> | null = null;
  readonly actorId: ActorId;
  readonly chainId: ChainId;
  readonly callId: string;
  readonly generation: number;
  private readonly checkCancelled: () => boolean;
  private readonly callOutbound: (
    target: ActorId,
    payload: unknown,
  ) => Promise<unknown>;

  constructor(
    actorId: ActorId,
    chainId: ChainId,
    callId: string,
    generation: number,
    checkCancelled: () => boolean,
    callOutbound: (target: ActorId, payload: unknown) => Promise<unknown>,
  ) {
    this.actorId = actorId;
    this.chainId = chainId;
    this.callId = callId;
    this.generation = generation;
    this.checkCancelled = checkCancelled;
    this.callOutbound = callOutbound;
  }

  bindTurn(binding: TurnBinding<S> | null): void {
    this.binding = binding;
  }

  /** Called when the segment finishes (success, failure or cancellation). */
  close(): void {
    this.binding = null;
  }

  get turnSeq(): number {
    return this.requireLive().turn.seq;
  }

  get cancelled(): boolean {
    return this.checkCancelled();
  }

  throwIfCancelled(): void {
    if (this.checkCancelled()) {
      throw new CancelledError('chain cancelled');
    }
  }

  getState(): S {
    return this.requireLive().working;
  }

  setState(next: S): void {
    const b = this.requireLive();
    b.working = next;
    b.dirty = true;
  }

  patchState(patch: Partial<S>): void {
    const b = this.requireLive();
    b.working = { ...b.working, ...patch };
    b.dirty = true;
  }

  async call<T>(target: ActorId, payload: unknown): Promise<T> {
    // The runtime performs commit + suspend + resume around the transport hop.
    return (await this.callOutbound(target, payload)) as T;
  }

  private requireLive(): TurnBinding<S> {
    if (this.binding === null || !this.binding.live) {
      const seq = this.binding ? this.binding.turn.seq : -1;
      throw new TurnEndedError(this.actorId, seq);
    }
    return this.binding;
  }
}
