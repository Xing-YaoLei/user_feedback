/**
 * A scriptable in-memory target-service adapter with:
 *   - per-operation-id idempotency (replays return the stored reply)
 *   - fault injection (fail before or after applying, to model a lost reply)
 *   - a query surface that distinguishes an initial plan batch from a fault resend
 *   - member-level revocation, independent of sibling successes
 *
 * It never touches the network; all state is local to the test process.
 */

import type {
  AdapterBatchReply,
  AdapterBatchRequest,
  AdapterMemberStatus,
  RenewalAdapter,
} from "./executor.ts";

export interface StoredReply {
  reply: AdapterBatchReply;
  /** Applied ticks per session, in case a replay asks again. */
  appliedAt: Map<string, number>;
  /** How many times this operation id was received. */
  received: number;
  /** First time the reply was produced. */
  createdAt: number;
}

export interface AdapterMemberPlan {
  status: AdapterMemberStatus;
  window?: { open: number; close: number };
  /**
   * Reply with this generation instead of the requested one, modelling a late
   * receipt produced by an older generation of the same session.
   */
  replyGeneration?: number;
}

export interface FaultPlan {
  /** Throw before applying anything (safe to retry). */
  failBeforeApply?: boolean;
  /**
   * Apply renewals but throw before returning the reply, modelling a response
   * lost in flight. A retry by the same operation id replays the stored reply.
   */
  loseReplyAfterApply?: boolean;
  /** Override settlement for specific members by session id. */
  members?: Record<string, AdapterMemberPlan>;
}

export interface RecordedCall {
  operationId: string;
  service: string;
  at: number;
  members: string[];
  recovered: boolean;
}

export class FakeAdapter implements RenewalAdapter {
  readonly #replies = new Map<string, StoredReply>();
  readonly #faults = new Map<string, FaultPlan>();
  readonly #received = new Map<string, number>();
  readonly #applyTimes: (() => number)[] = [];
  readonly calls: { initial: RecordedCall[]; resend: RecordedCall[] } = {
    initial: [],
    resend: [],
  };
  /** Sessions whose renewal was actually applied (live-side effect). */
  readonly #live = new Map<string, { generation: number; window?: { open: number; close: number } }>();

  readonly #now: () => number;

  constructor(now: () => number = () => 0) {
    this.#now = now;
  }

  /** Queue a fault for the next send of this operation id. */
  injectFault(operationId: string, plan: FaultPlan): void {
    this.#faults.set(operationId, plan);
  }

  liveState(sessionId: string): { generation: number; window?: { open: number; close: number } } | undefined {
    return this.#live.get(sessionId);
  }

  /** Forget every operation id; useful for a fresh run in the same test. */
  reset(): void {
    this.#replies.clear();
    this.#faults.clear();
    this.#received.clear();
    this.#live.clear();
    this.calls.initial.length = 0;
    this.calls.resend.length = 0;
  }

  send(request: AdapterBatchRequest): AdapterBatchReply {
    const isReplay = this.#replies.has(request.operationId);
    const kind = isReplay ? "resend" : "initial";
    this.#received.set(request.operationId, (this.#received.get(request.operationId) ?? 0) + 1);
    this.calls[kind].push({
      operationId: request.operationId,
      service: request.service,
      at: this.#now(),
      members: request.members.map((m) => m.sessionId),
      recovered: isReplay,
    });

    const fault = !isReplay ? this.#faults.get(request.operationId) : undefined;
    if (fault) this.#faults.delete(request.operationId);
    if (fault?.failBeforeApply) {
      throw new Error(`injected transport failure before apply for ${request.operationId}`);
    }

    if (!isReplay) {
      const reply = this.#apply(request, fault);
      const stored: StoredReply = {
        reply,
        appliedAt: new Map(reply.members.map((m) => [m.sessionId, this.#now()])),
        received: 1,
        createdAt: this.#now(),
      };
      this.#replies.set(request.operationId, stored);
      if (fault?.loseReplyAfterApply) {
        throw new Error(`injected lost reply after apply for ${request.operationId}`);
      }
      return reply;
    }

    const stored = this.#replies.get(request.operationId)!;
    stored.received++;
    return stored.reply;
  }

  query(operationId: string): AdapterBatchReply | undefined {
    return this.#replies.get(operationId)?.reply;
  }

  /** Existence helper for tests. */
  has(operationId: string): boolean {
    return this.#replies.has(operationId);
  }

  receivedCount(operationId: string): number {
    return this.#received.get(operationId) ?? 0;
  }

  #apply(request: AdapterBatchRequest, fault?: FaultPlan): AdapterBatchReply {
    const members = request.members.map((member) => {
      const plan: AdapterMemberPlan = fault?.members?.[member.sessionId] ?? { status: "renewed" };
      const replyGeneration = plan.replyGeneration ?? member.generation;
      if (plan.status === "renewed") {
        // Default new window: the next slice starting at `at`.
        const window = plan.window ?? { open: request.at, close: request.at + 10 };
        const existing = this.#live.get(member.sessionId);
        if (existing && existing.generation > member.generation) {
          return {
            sessionId: member.sessionId,
            generation: replyGeneration,
            status: "failed" as const,
          };
        }
        // A stale-generation reply must not overwrite newer live state.
        if (!existing || existing.generation <= replyGeneration) {
          this.#live.set(member.sessionId, { generation: replyGeneration, window });
        }
        return {
          sessionId: member.sessionId,
          generation: replyGeneration,
          status: plan.status,
          window,
        };
      }
      if (plan.status === "revoked") {
        this.#live.delete(member.sessionId);
        return {
          sessionId: member.sessionId,
          generation: replyGeneration,
          status: plan.status,
        };
      }
      return {
        sessionId: member.sessionId,
        generation: replyGeneration,
        status: plan.status,
      };
    });
    return { operationId: request.operationId, service: request.service, members };
  }
}
