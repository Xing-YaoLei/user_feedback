/**
 * Execution layer: turns a preview into adapter calls with generation checks,
 * per-member settlement and idempotent fault resends.
 *
 * State rules
 * -----------
 * - Only *unsent* batches are re-planned. Once a batch has been sent, its member
 *   set and operation id are frozen forever.
 * - New sessions, revocations and the new windows returned by successful
 *   receipts only feed the next preview; they never disturb sent batches.
 * - Before every send the actual tick and every member's current generation and
 *   window are re-checked. Invalid members are dropped from the request. If the
 *   batch is past its last tick it fails explicitly (`state: "expired"`).
 * - A reply is settled member by member. A revocation of one member does not
 *   undo a sibling's success, and a receipt carrying an older generation is
 *   ignored instead of being allowed to revive a newer session.
 * - A resend always reuses the batch's operation id; the adapter is expected to
 *   deduplicate by that id. Before re-sending, the executor asks the adapter to
 *   `query` the operation id so an already-applied send whose reply was lost is
 *   recovered without a second application. The audit labels each attempt as
 *   `initial` or `resend`.
 */

import type { BatchPlan, GroupedSession, Preview, Session } from "./planner.ts";
import { previewBatches } from "./planner.ts";

export type SettlementStatus =
  | "renewed"
  | "revoked"
  | "stale-ignored"
  | "unacknowledged"
  | "invalid-member";

export interface MemberSettlement {
  sessionId: string;
  generation: number;
  status: SettlementStatus;
  /** New window returned on success, if any. */
  window?: { open: number; close: number };
  /** For invalid members, why they were dropped before the request. */
  reason?: string;
}

export interface AdapterMember {
  sessionId: string;
  generation: number;
  window: { open: number; close: number };
}

export interface AdapterBatchRequest {
  operationId: string;
  service: string;
  /** Actual send tick (inside the batch's window intersection). */
  at: number;
  members: AdapterMember[];
}

export type AdapterMemberStatus = "renewed" | "revoked" | "failed";

export interface AdapterReplyMember {
  sessionId: string;
  generation: number;
  status: AdapterMemberStatus;
  /** New window on renewal; may be attached to the session's next cycle. */
  window?: { open: number; close: number };
}

export interface AdapterBatchReply {
  operationId: string;
  service: string;
  members: AdapterReplyMember[];
}

export interface RenewalAdapter {
  /**
   * Send one batch. Must be idempotent per `operationId`: a repeated send with
   * the same id returns the stored reply without applying the renewals twice.
   */
  send(request: AdapterBatchRequest): AdapterBatchReply | Promise<AdapterBatchReply>;
  /** Look up the outcome of a previously seen operation id. */
  query(operationId: string): AdapterBatchReply | undefined;
}

export interface Attempt {
  kind: "initial" | "resend";
  at: number;
  outcome: "applied" | "error" | "recovered-via-query";
  error?: string;
}

export interface BatchRecord {
  operationId: string;
  service: string;
  plannedAt: number;
  window: { open: number; close: number };
  /** Why this batch was formed (same text as the plan's `basis`). */
  basis: string;
  plannedMembers: { sessionId: string; generation: number; cycle?: number }[];
  state: "planned" | "deferred" | "sent" | "expired" | "void";
  /** Actual tick at which the request was sent, once sent. */
  sentAt?: number;
  /** Members dropped by the pre-send recheck, with reasons. */
  dropped: { sessionId: string; reason: string }[];
  attempts: Attempt[];
  reply?: AdapterBatchReply;
  settlements: MemberSettlement[];
  failureReason?: string;
}

export interface OperationQuery {
  operationId: string;
  /** Whether the executor's ledger knows this operation id. */
  found: boolean;
  service?: string;
  plannedAt?: number;
  state?: BatchRecord["state"];
  /**
   * "initial-plan"  the batch came from the initial (or a fresh) plan and has
   *                 not resorted to a fault retry;
   * "fault-resend"  a previous attempt failed or the reply was lost, so this id
   *                 is being resent.
   */
  kind: "initial-plan" | "fault-resend";
  /** True once any attempt has been made (successful or not). */
  attempted: boolean;
  /** Ledger attempts for this id, with initial vs resend labels. */
  attempts: Attempt[];
  /** True when at least one attempt failed or was recovered after a fault. */
  hasFaultHistory: boolean;
  settlements: MemberSettlement[];
  /** Adapter-side stored reply, when the adapter has applied this id. */
  reply?: AdapterBatchReply;
  /** Whether the adapter has already stored a reply for this id. */
  adapterApplied: boolean;
}

export interface ExecuteResult {
  sent: BatchRecord[];
  deferred: BatchRecord[];
  failed: BatchRecord[];
  /** Batches that had no valid members left before sending. */
  voided: BatchRecord[];
  /** Sessions that were dropped from requests because they were invalid. */
  droppedMembers: { sessionId: string; service: string; reason: string }[];
  /** Actual adapter `send` calls made in this execution (query recovery excluded). */
  calls: number;
}

interface SessionState {
  session: Session;
  status: "pending" | "renewed" | "revoked" | "failed";
  nextWindow?: { open: number; close: number };
}

export interface BatcherOptions {
  adapter: RenewalAdapter;
  clock: () => number;
  cap: number;
}

/**
 * Deterministic, collision-free operation id: same service, same members and
 * generations, same renewal cycle and same planned tick -> same id. Components
 * are URI-encoded so separators inside ids cannot make two batches collide.
 */
export function operationIdFor(
  service: string,
  members: { sessionId: string; generation: number; cycle?: number }[],
  plannedAt: number,
): string {
  const canonical = [...members]
    .map((m) => {
      const cycle = m.cycle ? `#${m.cycle}` : "";
      return `${encodeURIComponent(m.sessionId)}@${m.generation}${cycle}`;
    })
    .sort()
    .join(",");
  return `op:${encodeURIComponent(service)}:${plannedAt}:${canonical}`;
}

export class RenewalBatcher {
  readonly #adapter: RenewalAdapter;
  readonly #clock: () => number;
  readonly #cap: number;
  readonly #sessions = new Map<string, SessionState>();
  readonly #records: BatchRecord[] = [];
  readonly #dropped: { sessionId: string; service: string; reason: string }[] = [];

  constructor(options: BatcherOptions) {
    if (!Number.isInteger(options.cap) || options.cap < 1) {
      throw new RangeError(`cap must be a positive integer, got ${options.cap}`);
    }
    this.#adapter = options.adapter;
    this.#clock = options.clock;
    this.#cap = options.cap;
  }

  /** Add a new session. A newer generation for an existing id replaces it. */
  addSession(session: Session): void {
    const existing = this.#sessions.get(session.id);
    if (existing) {
      if (existing.session.generation >= session.generation) {
        // Equal or older generations never replace live state (no revival).
        return;
      }
    }
    this.#sessions.set(session.id, {
      session: { ...session, cancelled: false },
      status: "pending",
      nextWindow: undefined,
    });
  }

  /** Add a batch of sessions already grouped under one target service. */
  addServiceGroup(service: string, sessions: readonly GroupedSession[]): void {
    for (const s of sessions) this.addSession({ ...s, service });
  }

  /**
   * Revoke a session. Without a generation, any live entry is revoked. An older
   * generation's revocation never touches a newer session.
   */
  revoke(sessionId: string, generation?: number): void {
    const state = this.#sessions.get(sessionId);
    if (!state) return;
    if (generation !== undefined && generation !== state.session.generation) {
      // A revocation naming a different generation is not about this session;
      // in particular an older generation must not revoke a newer one.
      return;
    }
    state.status = "revoked";
  }

  /**
   * Promote the new windows returned by successful receipts into the next
   * renewal cycle. Sent batches are untouched; only future previews see these
   * sessions again.
   */
  advanceRenewedToNextWindow(): number {
    let advanced = 0;
    for (const state of this.#sessions.values()) {
      if (state.status !== "renewed" || !state.nextWindow) continue;
      state.session = {
        ...state.session,
        open: state.nextWindow.open,
        close: state.nextWindow.close,
        cancelled: false,
        cycle: (state.session.cycle ?? 0) + 1,
      };
      state.nextWindow = undefined;
      state.status = "pending";
      advanced++;
    }
    return advanced;
  }

  /** Current generation, window and status of a session, for callers/tests. */
  getSession(
    sessionId: string,
  ): (Session & { status: string; nextWindow?: { open: number; close: number } }) | undefined {
    const state = this.#sessions.get(sessionId);
    if (!state) return undefined;
    return { ...state.session, status: state.status, nextWindow: state.nextWindow };
  }

  #pendingSessions(): Session[] {
    const out: Session[] = [];
    for (const state of this.#sessions.values()) {
      if (state.status !== "pending" || state.session.cancelled) continue;
      out.push(state.session);
    }
    return out;
  }

  /** Session ids held by an attempted frozen batch that can still be sent. */
  #frozenMemberIds(now: number): Set<string> {
    const ids = new Set<string>();
    for (const record of this.#records) {
      if (record.attempts.length === 0) continue;
      if (record.state !== "planned" && record.state !== "deferred") continue;
      // Once its last tick has passed the batch is history, not in flight.
      if (now > record.window.close) continue;
      for (const m of record.plannedMembers) ids.add(m.sessionId);
    }
    return ids;
  }

  /** Preview the fewest-call plan for the currently unsent fixed set. */
  preview(now?: number): Preview {
    const tick = now ?? this.#clock();
    const frozen = this.#frozenMemberIds(tick);
    // Frozen members already have a batch and its op id; do not plan them twice.
    const input = this.#pendingSessions().filter((s) => !frozen.has(s.id));
    return previewBatches(input, { cap: this.#cap, now: tick });
  }

  /**
   * Freeze the preview into batch records. Never-attempted records are rebuilt
   * (their op ids are deterministic), sent records and attempted records keep
   * their members and op ids. A never-attempted record whose last send tick has
   * passed is marked `expired` instead of silently dropped.
   */
  plan(now?: number): Preview {
    return this.#replan(now).preview;
  }

  #replan(now?: number): { preview: Preview; expired: BatchRecord[] } {
    const tick = now ?? this.#clock();
    const expired: BatchRecord[] = [];

    // Expire and drop non-attempted open records first, so the preview below
    // sees every member that became plannable again (including those whose
    // window has meanwhile closed, which the preview reports as missed).
    for (let i = this.#records.length - 1; i >= 0; i--) {
      const record = this.#records[i]!;
      // Void/expired records are history, never re-planned or removed.
      if (record.state !== "planned" && record.state !== "deferred") continue;
      if (tick > record.window.close) {
        // Past its last tick, a batch (attempted or not) can never be sent.
        record.state = "expired";
        record.failureReason = `last send tick ${record.window.close} passed; actual tick ${tick}`;
        expired.push(record);
        continue;
      }
      if (record.attempts.length > 0) continue; // frozen: keep op id and members
      this.#records.splice(i, 1);
    }

    const preview = this.preview(tick);
    for (const batch of preview.batches) {
      this.#records.push(toRecord(batch));
    }
    return { preview, expired };
  }

  /**
   * Execute the frozen plan at the injected clock.
   *
   * Explicit lifecycle: call {@link plan} after adding sessions, revoking them
   * or receiving fresh windows; `execute` then sends exactly that frozen plan.
   * If no open plan exists, one is computed at this tick first. Before each
   * send, the actual tick and every member's generation/window are re-checked;
   * invalid members are dropped, and a batch past its last tick fails explicitly.
   */
  async execute(now?: number): Promise<ExecuteResult> {
    const tick = now ?? this.#clock();
    const hasOpenPlans = this.#records.some(
      (r) => r.state === "planned" || r.state === "deferred",
    );
    const expired = hasOpenPlans ? [] : this.#replan(tick).expired;
    const sent: BatchRecord[] = [];
    const deferred: BatchRecord[] = [];
    const failed: BatchRecord[] = [...expired];
    const voided: BatchRecord[] = [];
    const dropped: { sessionId: string; service: string; reason: string }[] = [];
    let calls = 0;

    for (const record of this.#records) {
      if (record.state !== "planned" && record.state !== "deferred") continue;

      // The plan fixed this tick as the batch's common send instant (the
      // earliest closing member's deadline). Executing earlier would deviate
      // from that decision, so wait for it.
      if (tick < record.plannedAt) {
        record.state = "deferred";
        deferred.push(record);
        continue;
      }
      if (tick > record.window.close) {
        record.state = "expired";
        record.failureReason = `last send tick ${record.window.close} passed; actual tick ${tick}`;
        failed.push(record);
        continue;
      }

      // Re-check generation, revocation and window per member, right before
      // sending. Invalid members never enter the request.
      const droppedHere: { sessionId: string; reason: string }[] = [];
      const valid = record.plannedMembers.filter((m) => {
        const state = this.#sessions.get(m.sessionId);
        const reason = this.#invalidReason(state, m, tick);
        if (reason) {
          droppedHere.push({ sessionId: m.sessionId, reason });
          dropped.push({ sessionId: m.sessionId, service: record.service, reason });
          return false;
        }
        return true;
      });
      record.dropped = droppedHere;

      if (valid.length === 0) {
        record.state = "void";
        record.settlements = record.plannedMembers.map((m) => ({
          sessionId: m.sessionId,
          generation: m.generation,
          status: "invalid-member" as const,
          reason: record.dropped.find((d) => d.sessionId === m.sessionId)?.reason,
        }));
        voided.push(record);
        continue;
      }

      const request: AdapterBatchRequest = {
        operationId: record.operationId,
        service: record.service,
        at: tick,
        members: valid.map((m) => {
          const state = this.#sessions.get(m.sessionId)!;
          return {
            sessionId: m.sessionId,
            generation: m.generation,
            window: { open: state.session.open, close: state.session.close },
          };
        }),
      };

      const kind: Attempt["kind"] = record.attempts.length === 0 ? "initial" : "resend";
      let reply: AdapterBatchReply | undefined;
      if (kind === "resend") {
        // Recover an applied send whose reply was lost, before re-sending.
        reply = this.#adapter.query(record.operationId);
        if (reply) {
          record.attempts.push({ kind, at: tick, outcome: "recovered-via-query" });
        }
      }

      if (!reply) {
        try {
          reply = await this.#adapter.send(request);
          calls++;
          record.attempts.push({ kind, at: tick, outcome: "applied" });
        } catch (err) {
          record.attempts.push({
            kind,
            at: tick,
            outcome: "error",
            error: err instanceof Error ? err.message : String(err),
          });
          // Leave the batch planned so the next execute retries with the same id.
          record.state = "planned";
          continue;
        }
      }

      record.state = "sent";
      record.sentAt = tick;
      record.reply = reply;
      record.settlements = this.#settle(record, reply);
      sent.push(record);
    }

    this.#dropped.push(...dropped);

    return { sent, deferred, failed, voided, droppedMembers: dropped, calls };
  }

  /**
   * A reason why a planned member cannot be sent right now, or `undefined`
   * when it is valid at `tick`.
   */
  #invalidReason(
    state: SessionState | undefined,
    member: { sessionId: string; generation: number; cycle?: number },
    tick: number,
  ): string | undefined {
    if (!state) return "missing";
    if (state.status === "revoked") return "revoked";
    if (state.status !== "pending") return `already-${state.status}`;
    if (state.session.generation !== member.generation) return "generation-changed";
    if ((state.session.cycle ?? 0) !== (member.cycle ?? 0)) return "cycle-changed";
    if (tick < state.session.open || tick > state.session.close) return "window-mismatch";
    if (state.session.cancelled) return "cancelled";
    return undefined;
  }

  /** Settle a batch reply member by member, independent of siblings. */
  #settle(record: BatchRecord, reply: AdapterBatchReply): MemberSettlement[] {
    const settlements: MemberSettlement[] = [];
    const droppedReasons = new Map(record.dropped.map((d) => [d.sessionId, d.reason] as const));

    for (const planned of record.plannedMembers) {
      const reason = droppedReasons.get(planned.sessionId);
      if (reason) {
        // Invalid members were never in the request; leave their live state as
        // it is so a newer generation or revoked session keeps its own status.
        settlements.push({
          sessionId: planned.sessionId,
          generation: planned.generation,
          status: "invalid-member",
          reason,
        });
        continue;
      }

      const replyMember = reply.members.find((m) => m.sessionId === planned.sessionId);
      const state = this.#sessions.get(planned.sessionId);

      if (!replyMember) {
        settlements.push({
          sessionId: planned.sessionId,
          generation: planned.generation,
          status: "unacknowledged",
        });
        if (state && state.session.generation === planned.generation) {
          state.status = "failed";
        }
        continue;
      }

      // A late receipt for an older generation must not revive a newer session.
      if (!state || state.session.generation !== replyMember.generation) {
        settlements.push({
          sessionId: planned.sessionId,
          generation: replyMember.generation,
          status: "stale-ignored",
        });
        continue;
      }
      if (replyMember.generation !== planned.generation) {
        settlements.push({
          sessionId: planned.sessionId,
          generation: replyMember.generation,
          status: "stale-ignored",
        });
        continue;
      }
      switch (replyMember.status) {
        case "renewed": {
          // Only this member is renewed; siblings keep their own outcomes.
          state.status = "renewed";
          if (replyMember.window) state.nextWindow = { ...replyMember.window };
          settlements.push({
            sessionId: planned.sessionId,
            generation: planned.generation,
            status: "renewed",
            window: replyMember.window ? { ...replyMember.window } : undefined,
          });
          break;
        }
        case "revoked": {
          state.status = "revoked";
          settlements.push({
            sessionId: planned.sessionId,
            generation: planned.generation,
            status: "revoked",
          });
          break;
        }
        default: {
          state.status = "failed";
          settlements.push({
            sessionId: planned.sessionId,
            generation: planned.generation,
            status: "unacknowledged",
          });
          break;
        }
      }
    }
    return settlements;
  }

  /** All batch records, frozen and otherwise, for auditing. */
  audit(): readonly BatchRecord[] {
    return this.#records;
  }

  /** Number of adapter `send` attempts recorded, including faulted and resent. */
  callCount(): number {
    return this.#records.reduce((n, r) => n + r.attempts.length, 0);
  }

  /**
   * Query one operation id, distinguishing an initial planned batch (not yet
   * attempted) from a fault resend, and surfacing the adapter's stored reply.
   */
  query(operationId: string): OperationQuery {
    const record = this.#records.find((r) => r.operationId === operationId);
    const reply = this.#adapter.query(operationId);
    if (!record) {
      return {
        operationId,
        found: false,
        kind: "initial-plan",
        attempted: false,
        attempts: [],
        hasFaultHistory: false,
        settlements: [],
        reply,
        adapterApplied: reply !== undefined,
      };
    }
    const failedAttempts = record.attempts.filter(
      (a) => a.outcome === "error" || a.outcome === "recovered-via-query",
    );
    const kind: OperationQuery["kind"] =
      failedAttempts.length > 0 || record.attempts.some((a) => a.kind === "resend")
        ? "fault-resend"
        : "initial-plan";
    return {
      operationId,
      found: true,
      service: record.service,
      plannedAt: record.plannedAt,
      state: record.state,
      kind,
      attempted: record.attempts.length > 0,
      attempts: [...record.attempts],
      hasFaultHistory: failedAttempts.length > 0,
      settlements: [...record.settlements],
      reply,
      adapterApplied: reply !== undefined,
    };
  }

  droppedAudit(): readonly { sessionId: string; service: string; reason: string }[] {
    return this.#dropped;
  }

  /** Human-auditable summary: every batch, its window and actual send tick. */
  summary(): string[] {
    return this.#records.map((r) => {
      const members = r.plannedMembers.map((m) => `${m.sessionId}@${m.generation}`).join(",");
      const sent = r.sentAt === undefined ? "" : ` sentAt=${r.sentAt}`;
      return (
        `[${r.state}] ${r.service} op=${r.operationId} plannedAt=${r.plannedAt}` +
        ` window=[${r.window.open},${r.window.close}]${sent} members={${members}}` +
        (r.failureReason ? ` reason=${r.failureReason}` : "") +
        ` basis="${r.basis}"`
      );
    });
  }
}

function toRecord(batch: BatchPlan): BatchRecord {
  const plannedMembers = batch.members.map((m) => ({
    sessionId: m.id,
    generation: m.generation,
    ...(m.cycle ? { cycle: m.cycle } : {}),
  }));
  return {
    operationId: operationIdFor(batch.service, plannedMembers, batch.at),
    service: batch.service,
    plannedAt: batch.at,
    window: { ...batch.window },
    basis: batch.basis,
    plannedMembers,
    state: "planned",
    dropped: [],
    attempts: [],
    settlements: [],
  };
}
