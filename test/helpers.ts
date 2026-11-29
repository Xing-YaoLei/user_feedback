/**
 * Shared test scaffolding: counter-style actor states, a handler registry and
 * promise-based gates used to interleave call chains deterministically.
 */

import type { ActorContext, ActorHandler } from '../src/types.ts';

export interface CounterState {
  actorId: string;
  value: number;
  /** Ordered audit trail appended inside handlers, including turn numbers. */
  log: string[];
}

export const makeCounterState = (actorId: string): CounterState => ({
  actorId,
  value: 0,
  log: [],
});

/** Resolve-once gate used to block/flush handler steps from the test driver. */
export class Gate {
  private resolveFn: (() => void) | null = null;
  private rejectFn: ((err: Error) => void) | null = null;
  readonly promise: Promise<void>;
  private opened = false;

  constructor() {
    this.promise = new Promise<void>((resolve, reject) => {
      this.resolveFn = resolve;
      this.rejectFn = reject;
    });
  }

  open(): void {
    if (this.opened) return;
    this.opened = true;
    this.resolveFn?.();
  }

  fail(err: Error): void {
    if (this.opened) return;
    this.opened = true;
    this.rejectFn?.(err);
  }

  get isOpen(): boolean {
    return this.opened;
  }
}

/**
 * Build the A/B handler pair that exercises the reentrant cycle:
 *
 *   A.handle('cycle'):
 *     turn 1: value += 1, then ctx.call(B, { from: 'A' })   -- commit + suspend
 *     turn 2: value += 10, return
 *
 *   B.handle({ from: 'A' }):
 *     turn 1: value += 100, then ctx.call(A, 'reenter')      -- commit + suspend
 *     turn 2: value += 1000, return
 *
 *   A.handle('reenter') (descendant of the same chain):
 *     turn: value += 2 (visible after the suspended A turn committed)
 */
export interface CycleHooks {
  /** Blocked right before A starts its second turn (after B's reply). */
  beforeASecondTurn?: Gate;
  /** Blocked right before B calls back into A. */
  beforeBCallsA?: Gate;
  /** Blocked while A's reentrant handler runs (after it read state). */
  insideReenter?: Gate;
  /** When true, A's second turn throws AFTER the first turn committed. */
  failASecondTurn?: boolean;
}

export function buildCycleHandlers(hooks: CycleHooks = {}): {
  handlers: Record<string, ActorHandler<CounterState>>;
} {
  const handlers: Record<string, ActorHandler<CounterState>> = {
    A: async (payload, ctx: ActorContext<CounterState>) => {
      const kind = (payload as { kind?: string } | string)?.valueOf();
      if (kind === 'reenter') {
        const s = ctx.getState();
        s.log.push(`A.reenter:t${ctx.turnSeq}:v${s.value}`);
        if (hooks.insideReenter) await hooks.insideReenter.promise;
        ctx.patchState({ value: s.value + 2 });
        return { at: 'A.reenter', turn: ctx.turnSeq, version: s.value + 2 };
      }
      if (kind === 'foreign') {
        const s = ctx.getState();
        s.log.push(`A.foreign:t${ctx.turnSeq}:v${s.value}`);
        ctx.patchState({ value: s.value + 100 });
        return { at: 'A.foreign', turn: ctx.turnSeq, saw: s.value };
      }
      // 'cycle'
      const s1 = ctx.getState();
      s1.log.push(`A.cycle1:t${ctx.turnSeq}:v${s1.value}`);
      ctx.patchState({ value: s1.value + 1 });
      const bReply = await ctx.call<{ at: string }>('B', { from: 'A' });

      if (hooks.beforeASecondTurn) await hooks.beforeASecondTurn.promise;
      const s2 = ctx.getState();
      s2.log.push(`A.cycle2:t${ctx.turnSeq}:v${s2.value}`);
      if (hooks.failASecondTurn) {
        throw new Error('planned failure in A second turn');
      }
      ctx.patchState({ value: s2.value + 10 });
      return { at: 'A', bReply, finalValue: s2.value + 10 };
    },

    B: async (payload, ctx: ActorContext<CounterState>) => {
      const s1 = ctx.getState();
      s1.log.push(`B.1:t${ctx.turnSeq}:v${s1.value}`);
      ctx.patchState({ value: s1.value + 100 });
      if (hooks.beforeBCallsA) await hooks.beforeBCallsA.promise;
      const aReply = await ctx.call<{ at: string }>('A', 'reenter');
      const s2 = ctx.getState();
      s2.log.push(`B.2:t${ctx.turnSeq}:v${s2.value}`);
      ctx.patchState({ value: s2.value + 1000 });
      return { at: 'B', aReply, finalValue: s2.value + 1000 };
    },

    /** Handler that suspends on a downstream call and never resolves on its own. */
    Blocker: async (payload, ctx: ActorContext<CounterState>) => {
      const s = ctx.getState();
      s.log.push(`Blocker:t${ctx.turnSeq}`);
      ctx.patchState({ value: s.value + 1 });
      if (payload === 'go') {
        // Call an actor whose delivery is held open by the test transport.
        return await ctx.call('Hanging', 'ping');
      }
      // Any other payload is a normal, completing call (used by foreign chains).
      return { at: 'Blocker', turn: ctx.turnSeq, value: s.value + 1 };
    },

    Hanging: async (_payload, ctx) => {
      // Cooperative cancellation: poll the propagated flag and abort quickly.
      for (;;) {
        ctx.throwIfCancelled();
        await new Promise((r) => setTimeout(r, 2));
      }
    },
  };

  return { handlers };
}
