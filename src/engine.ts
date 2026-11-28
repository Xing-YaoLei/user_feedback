import { createHash } from "node:crypto";

import { InputError } from "./errors.ts";
import { IntervalSet } from "./intervals.ts";
import type {
  CausalDeliveryOptions,
  DeliveredEvent,
  DeliveredRecord,
  DeliveryCallback,
  DrainResult,
  EventIdentity,
  EventInput,
  IngestResult,
  MissingInterval,
  PendingRequirementReport,
  PublisherId,
  PublisherRegistration,
  RevisionId,
  RevisionSnapshot,
  SkipProof,
  SkipProofResult,
  SourceSnapshot,
} from "./types.ts";

interface RosterEntry {
  generation: number;
}

interface PendingEvent {
  identity: EventIdentity;
  vector: Readonly<Record<PublisherId, number>>;
  payload: Uint8Array;
  payloadBytes: number;
  contentHash: string;
  inflight: boolean;
}

interface SourceState {
  publisher: PublisherId;
  generation: number;
  /** Positions filtered out by valid proofs bound to this revision. */
  skip: IntervalSet;
  /** Positions actually delivered and confirmed in this revision. */
  delivered: IntervalSet;
  /** `skip ∪ delivered`: the only evidence that may satisfy a dependency. */
  covered: IntervalSet;
  /** Accepted, not yet confirmed events, keyed by own sequence number. */
  pending: Map<number, PendingEvent>;
}

interface AcceptedRecord {
  identity: EventIdentity;
  contentHash: string;
  delivered: boolean;
}

interface RevisionState {
  id: RevisionId;
  sources: Map<PublisherId, SourceState>;
  accepted: Map<string, AcceptedRecord>;
  backlogBytes: number;
  confirmedDeliveries: number;
  draining: boolean;
}

const utf8 = new TextEncoder();

/**
 * Revision-scoped causal delivery engine.
 *
 * Invariants:
 *  1. An event is handed to the application callback only when every causal
 *     predecessor — the implicit same-source prefix `1..seq-1` plus every
 *     vector entry `source -> N` (meaning `1..N` of that source) — is covered by
 *     a confirmed delivery or a valid skip proof of the *active* revision.
 *  2. A frontier never claims contiguity across a hole: `coveredPrefix` stops
 *     at the first uncovered position instead of reporting the maximum seen.
 *  3. Backlog is metered in real payload bytes. Capacity rejection affects new
 *     payloads only: proofs and delivery confirmations keep flowing so blockers
 *     can be released.
 *  4. Revision state is fully isolated. A proof bound to an old revision can
 *     never unlock a message in a newer one.
 *  5. Contradictory input is reported as `InputError`; payloads are never
 *     silently discarded.
 */
export class CausalDelivery {
  readonly #publishers: Map<PublisherId, RosterEntry>;
  readonly #order: readonly PublisherId[];
  readonly #deliver: DeliveryCallback;
  readonly #capacityBytes: number;
  readonly #revisions = new Map<RevisionId, RevisionState>();
  #current: RevisionState;

  constructor(options: CausalDeliveryOptions) {
    const roster = normalizeRoster(options.publishers ?? []);
    this.#publishers = roster.entries;
    this.#order = roster.order;

    if (typeof options.deliver !== "function") {
      throw new TypeError("options.deliver must be a function");
    }
    this.#deliver = options.deliver;

    const capacity = options.capacityBytes ?? Number.POSITIVE_INFINITY;
    if (typeof capacity !== "number" || Number.isNaN(capacity) || capacity < 0) {
      throw new RangeError("options.capacityBytes must be a non-negative number");
    }
    this.#capacityBytes = capacity;

    const initialId = options.initialRevision ?? "rev-1";
    if (typeof initialId !== "string" || initialId.length === 0) {
      throw new TypeError("options.initialRevision must be a non-empty string");
    }
    this.#current = this.#createRevision(initialId);
    this.#revisions.set(initialId, this.#current);
  }

  get revision(): RevisionId {
    return this.#current.id;
  }

  get backlogBytes(): number {
    return this.#current.backlogBytes;
  }

  get capacityBytes(): number {
    return this.#capacityBytes;
  }

  publisherIds(): PublisherId[] {
    return [...this.#order];
  }

  generationOf(publisher: PublisherId): number {
    return this.#requirePublisher(publisher).generation;
  }

  /**
   * Accepts an event into the active revision.
   *
   * - Same identity + same payload bytes -> `duplicate`, nothing is re-queued.
   * - Same identity + different bytes    -> `DUPLICATE_CONFLICT` error.
   * - Identity already filtered/delivered -> `PROOF_CONFLICT` error (the
   *   payload would otherwise be silently swallowed).
   * - Over capacity                      -> `rejected`, no state change.
   */
  ingest(input: EventInput): IngestResult {
    const state = this.#current;
    const identity = this.#identityOf(input);
    const payload = normalizePayload(input.payload);
    const payloadBytes = payload.byteLength;
    const contentHash = hashPayload(payload);
    const key = identityKey(identity);

    const accepted = state.accepted.get(key);
    if (accepted !== undefined) {
      if (accepted.contentHash !== contentHash) {
        throw new InputError(
          "DUPLICATE_CONFLICT",
          `${describeIdentity(identity)} was already accepted with different payload bytes`,
          { identity, acceptedHash: accepted.contentHash, incomingHash: contentHash },
        );
      }
      return { status: "duplicate", revision: state.id, identity };
    }

    const source = this.#source(state, identity.publisher);
    if (source.skip.covers(identity.seq) || source.delivered.covers(identity.seq)) {
      throw new InputError(
        "PROOF_CONFLICT",
        `${describeIdentity(identity)} falls inside a range already filtered or delivered in revision ${state.id}`,
        {
          revision: state.id,
          identity,
          delivered: source.delivered.covers(identity.seq),
          skip: source.skip.covers(identity.seq),
        },
      );
    }

    if (source.pending.has(identity.seq)) {
      // `accepted` and `pending` are keyed identically, so this is unreachable
      // unless bookkeeping diverged; fail loudly instead of overwriting a
      // payload that we would then never deliver.
      throw new InputError(
        "PROOF_CONFLICT",
        `${describeIdentity(identity)} is already pending in revision ${state.id}`,
        { revision: state.id, identity },
      );
    }

    const vector = this.#normalizeVector(identity, input.vector);

    if (state.backlogBytes + payloadBytes > this.#capacityBytes) {
      return {
        status: "rejected",
        revision: state.id,
        identity,
        reason: "capacity",
        capacityBytes: this.#capacityBytes,
        backlogBytes: state.backlogBytes,
        payloadBytes,
      };
    }

    source.pending.set(identity.seq, {
      identity,
      vector,
      payload,
      payloadBytes,
      contentHash,
      inflight: false,
    });
    state.accepted.set(key, { identity, contentHash, delivered: false });
    state.backlogBytes += payloadBytes;

    return {
      status: "queued",
      revision: state.id,
      identity,
      payloadBytes,
      backlogBytes: state.backlogBytes,
    };
  }

  /**
   * Records a filter-layer skip proof.
   *
   * The proof is bound to `proof.revision` when supplied, otherwise to the
   * revision that is current right now. A proof naming a retired revision is
   * recorded against that revision only and reported as `stale`; it can never
   * release a message in the active revision.
   *
   * A proof that overlaps an already accepted visible event (pending or
   * delivered) is contradictory and raises `PROOF_CONFLICT`.
   */
  addSkipProof(proof: SkipProof): SkipProofResult {
    if (proof === null || typeof proof !== "object") {
      throw new InputError("INVALID_PROOF", "skip proof must be an object", {});
    }

    const revisionId = proof.revision ?? this.#current.id;
    const state = this.#revisions.get(revisionId);
    if (state === undefined) {
      throw new InputError(
        "UNKNOWN_REVISION",
        `skip proof names unknown revision ${String(revisionId)}`,
        { revision: revisionId, currentRevision: this.#current.id },
      );
    }

    const { fromSeq, toSeq } = proof;
    if (
      !Number.isSafeInteger(fromSeq) ||
      !Number.isSafeInteger(toSeq) ||
      fromSeq < 1 ||
      toSeq < fromSeq
    ) {
      throw new InputError(
        "INVALID_PROOF",
        `skip proof range [${String(fromSeq)}, ${String(toSeq)}] is not a valid interval`,
        { revision: revisionId, publisher: proof.publisher, fromSeq, toSeq },
      );
    }

    const identity = this.#identityOf({
      publisher: proof.publisher,
      generation: proof.generation,
      seq: fromSeq,
    });
    const source = this.#source(state, identity.publisher);

    const conflict = this.#visibleConflict(source, state, fromSeq, toSeq);
    if (conflict !== undefined) {
      throw new InputError(
        "PROOF_CONFLICT",
        `skip proof [${String(fromSeq)}, ${String(toSeq)}] for ${identity.publisher} conflicts with accepted visible event at sequence ${String(conflict)} in revision ${state.id}`,
        {
          revision: state.id,
          publisher: identity.publisher,
          generation: identity.generation,
          fromSeq,
          toSeq,
          conflictingSeq: conflict,
        },
      );
    }

    source.skip.add(fromSeq, toSeq);
    source.covered.add(fromSeq, toSeq);

    return {
      status: revisionId === this.#current.id ? "applied" : "stale",
      revision: revisionId,
      currentRevision: this.#current.id,
      publisher: identity.publisher,
      generation: identity.generation,
      fromSeq,
      toSeq,
      coveredPrefix: source.covered.prefixLength(),
    };
  }

  /**
   * Hands every currently eligible event to the callback.
   *
   * Ordering is deterministic: roster order, then ascending sequence, repeated
   * until no further confirmation occurs. An event leaves the backlog only
   * after the callback confirms. A thrown/rejected callback leaves the event
   * pending, keeps its bytes counted, and is reported in `failed`; each event
   * is attempted at most once per drain call.
   *
   * Re-entrant calls (e.g. from inside the callback) return immediately with
   * `skipped: "drain-in-progress"` rather than interleaving two passes.
   *
   * If the active subscription revision is switched from inside the callback,
   * this drain stops handing further events to the application: a retired
   * revision must not keep delivering after the subscription moved on. Events
   * confirmed before the switch are kept; the rest stay pending on the retired
   * revision's frozen state.
   */
  async drain(): Promise<DrainResult> {
    const state = this.#current;
    if (state.draining) {
      return {
        revision: state.id,
        delivered: [],
        failed: [],
        backlogBytes: state.backlogBytes,
        skipped: "drain-in-progress",
      };
    }

    state.draining = true;
    const delivered: DeliveredRecord[] = [];
    const failed: { identity: EventIdentity; error: unknown }[] = [];
    const attempted = new Set<string>();
    let retired = false;

    try {
      let progressed = true;
      while (progressed) {
        progressed = false;
        for (const publisher of this.#order) {
          if (this.#current !== state) {
            retired = true;
            break;
          }
          const source = state.sources.get(publisher);
          if (source === undefined || source.pending.size === 0) {
            continue;
          }
          for (const seq of ascendingKeys(source.pending)) {
            if (this.#current !== state) {
              retired = true;
              break;
            }
            const pending = source.pending.get(seq);
            if (pending === undefined || pending.inflight) {
              continue;
            }
            const key = identityKey(pending.identity);
            if (attempted.has(key)) {
              continue;
            }
            if (missingIntervals(state, source, pending).length > 0) {
              continue;
            }

            attempted.add(key);
            pending.inflight = true;
            try {
              await this.#deliver(buildDeliveredEvent(state.id, pending));
            } catch (error) {
              pending.inflight = false;
              failed.push({ identity: pending.identity, error });
              continue;
            }

            source.pending.delete(seq);
            source.delivered.add(seq, seq);
            source.covered.add(seq, seq);
            state.backlogBytes -= pending.payloadBytes;
            state.confirmedDeliveries += 1;
            const record = state.accepted.get(key);
            if (record !== undefined) {
              record.delivered = true;
            }
            delivered.push({
              revision: state.id,
              publisher: pending.identity.publisher,
              generation: pending.identity.generation,
              seq,
              payloadBytes: pending.payloadBytes,
              contentHash: pending.contentHash,
            });
            progressed = true;
          }
        }
      }
    } finally {
      state.draining = false;
    }

    return {
      revision: state.id,
      delivered,
      failed,
      backlogBytes: state.backlogBytes,
      ...(retired ? { halted: "revision-switched" as const } : {}),
    };
  }

  /** Causal gaps each pending event is still waiting on, per source. */
  pendingRequirements(): PendingRequirementReport[] {
    const state = this.#current;
    const reports: PendingRequirementReport[] = [];
    for (const publisher of this.#order) {
      const source = state.sources.get(publisher);
      if (source === undefined) {
        continue;
      }
      for (const seq of ascendingKeys(source.pending)) {
        const pending = source.pending.get(seq)!;
        const missing = missingIntervals(state, source, pending);
        reports.push({
          revision: state.id,
          publisher: pending.identity.publisher,
          generation: pending.identity.generation,
          seq,
          vector: { ...pending.vector },
          status: pending.inflight ? "inflight" : "queued",
          missing,
          ready: missing.length === 0,
        });
      }
    }
    return reports;
  }

  /** Missing causal intervals for one pending event, or undefined if unknown. */
  missingFor(publisher: PublisherId, seq: number): MissingInterval[] | undefined {
    const state = this.#current;
    const source = state.sources.get(publisher);
    const pending = source?.pending.get(seq);
    if (source === undefined || pending === undefined) {
      return undefined;
    }
    return missingIntervals(state, source, pending);
  }

  /**
   * Starts an independent subscription revision. No pending events, proofs, or
   * delivery frontiers carry over. Revision ids are immutable once created.
   */
  switchRevision(revisionId: RevisionId): RevisionSnapshot {
    if (typeof revisionId !== "string" || revisionId.length === 0) {
      throw new TypeError("revisionId must be a non-empty string");
    }
    if (revisionId === this.#current.id) {
      return this.snapshot(revisionId);
    }
    if (this.#revisions.has(revisionId)) {
      throw new InputError(
        "REVISION_EXISTS",
        `revision ${revisionId} already exists; subscription revisions are immutable`,
        { revision: revisionId, currentRevision: this.#current.id },
      );
    }
    const state = this.#createRevision(revisionId);
    this.#revisions.set(revisionId, state);
    this.#current = state;
    return this.snapshot(revisionId);
  }

  snapshot(revisionId: RevisionId = this.#current.id): RevisionSnapshot {
    const state = this.#revisions.get(revisionId);
    if (state === undefined) {
      throw new InputError("UNKNOWN_REVISION", `unknown revision ${revisionId}`, {
        revision: revisionId,
      });
    }

    const sources: SourceSnapshot[] = this.#order.map((publisher) => {
      const source = state.sources.get(publisher)!;
      let pendingBytes = 0;
      for (const pending of source.pending.values()) {
        pendingBytes += pending.payloadBytes;
      }
      return {
        publisher,
        generation: source.generation,
        coveredPrefix: source.covered.prefixLength(),
        deliveredFrontier: source.delivered.prefixLength(),
        pendingEvents: source.pending.size,
        pendingBytes,
        skipRanges: source.skip.ranges().map(({ from, to }) => [from, to] as const),
        deliveredRanges: source.delivered.ranges().map(({ from, to }) => [from, to] as const),
      };
    });

    let pendingEvents = 0;
    for (const source of sources) {
      pendingEvents += source.pendingEvents;
    }

    return {
      revision: state.id,
      isCurrent: state.id === this.#current.id,
      backlogBytes: state.backlogBytes,
      confirmedDeliveries: state.confirmedDeliveries,
      pendingEvents,
      sources,
    };
  }

  #createRevision(id: RevisionId): RevisionState {
    const sources = new Map<PublisherId, SourceState>();
    for (const publisher of this.#order) {
      sources.set(publisher, {
        publisher,
        generation: this.#publishers.get(publisher)!.generation,
        skip: new IntervalSet(),
        delivered: new IntervalSet(),
        covered: new IntervalSet(),
        pending: new Map(),
      });
    }
    return {
      id,
      sources,
      accepted: new Map(),
      backlogBytes: 0,
      confirmedDeliveries: 0,
      draining: false,
    };
  }

  #source(state: RevisionState, publisher: PublisherId): SourceState {
    const source = state.sources.get(publisher);
    if (source === undefined) {
      throw new InputError("UNKNOWN_PUBLISHER", `publisher ${String(publisher)} is not registered`, {
        publisher,
      });
    }
    return source;
  }

  #requirePublisher(publisher: PublisherId): RosterEntry {
    const entry = this.#publishers.get(publisher);
    if (entry === undefined) {
      throw new InputError("UNKNOWN_PUBLISHER", `publisher ${String(publisher)} is not registered`, {
        publisher,
      });
    }
    return entry;
  }

  #identityOf(input: { publisher: PublisherId; generation?: number; seq: number }): EventIdentity {
    const entry = this.#requirePublisher(input.publisher);
    if (input.generation !== undefined && input.generation !== entry.generation) {
      throw new InputError(
        "GENERATION_MISMATCH",
        `publisher ${input.publisher} has generation ${String(entry.generation)}, got ${String(input.generation)}`,
        { publisher: input.publisher, expected: entry.generation, received: input.generation },
      );
    }
    if (!Number.isSafeInteger(input.seq) || input.seq < 1) {
      throw new InputError(
        "INVALID_SEQUENCE",
        `sequence ${String(input.seq)} is not a positive integer`,
        { publisher: input.publisher, seq: input.seq },
      );
    }
    return { publisher: input.publisher, generation: entry.generation, seq: input.seq };
  }

  #normalizeVector(
    identity: EventIdentity,
    vector: Readonly<Record<PublisherId, number>> | undefined,
  ): Readonly<Record<PublisherId, number>> {
    const normalized: Record<PublisherId, number> = {};
    if (vector === undefined) {
      return Object.freeze(normalized);
    }
    if (vector === null || typeof vector !== "object" || Array.isArray(vector)) {
      throw new InputError("INVALID_VECTOR", "dependency vector must be a plain object", {
        identity,
      });
    }

    for (const [source, value] of Object.entries(vector)) {
      if (!this.#publishers.has(source)) {
        throw new InputError(
          "INVALID_VECTOR",
          `dependency vector references unregistered publisher ${source}`,
          { identity, source },
        );
      }
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        throw new InputError(
          "INVALID_VECTOR",
          `dependency vector entry for ${source} is not a non-negative integer`,
          { identity, source, value },
        );
      }
      if (source === identity.publisher && value >= identity.seq) {
        throw new InputError(
          "INVALID_SELF_DEPENDENCY",
          `same-source dependency ${value} must be strictly below ${describeIdentity(identity)}`,
          { identity, dependency: value },
        );
      }
      if (value > 0) {
        normalized[source] = value;
      }
    }
    return Object.freeze(normalized);
  }

  /** First accepted visible position of `source` inside [fromSeq, toSeq]. */
  #visibleConflict(
    source: SourceState,
    state: RevisionState,
    fromSeq: number,
    toSeq: number,
  ): number | undefined {
    for (const seq of source.pending.keys()) {
      if (seq >= fromSeq && seq <= toSeq) {
        return seq;
      }
    }
    const deliveredHit = source.delivered.firstInRange(fromSeq, toSeq);
    if (deliveredHit !== undefined) {
      return deliveredHit;
    }
    // Bookkeeping guard: `accepted` mirrors pending/delivered, but scanning it
    // assures a bug cannot turn a proof into a payload sink.
    for (const record of state.accepted.values()) {
      const { identity } = record;
      if (
        identity.publisher === source.publisher &&
        identity.generation === source.generation &&
        identity.seq >= fromSeq &&
        identity.seq <= toSeq
      ) {
        return identity.seq;
      }
    }
    return undefined;
  }
}

function normalizeRoster(
  publishers: readonly (PublisherId | PublisherRegistration)[],
): { entries: Map<PublisherId, RosterEntry>; order: PublisherId[] } {
  const entries = new Map<PublisherId, RosterEntry>();
  const order: PublisherId[] = [];

  for (const item of publishers) {
    const registration: PublisherRegistration = typeof item === "string" ? { id: item } : item;
    if (registration === null || typeof registration !== "object") {
      throw new TypeError("publisher registration must be a string or an object");
    }
    if (typeof registration.id !== "string" || registration.id.length === 0) {
      throw new TypeError("publisher id must be a non-empty string");
    }
    if (entries.has(registration.id)) {
      throw new TypeError(`publisher ${registration.id} is registered twice`);
    }
    const generation = registration.generation ?? 1;
    if (!Number.isSafeInteger(generation) || generation < 1) {
      throw new RangeError(`publisher ${registration.id} generation must be a positive integer`);
    }
    entries.set(registration.id, { generation });
    order.push(registration.id);
  }

  return { entries, order };
}

function normalizePayload(payload: Uint8Array | string): Uint8Array {
  if (typeof payload === "string") {
    return utf8.encode(payload);
  }
  if (payload instanceof Uint8Array) {
    return new Uint8Array(payload);
  }
  throw new TypeError("payload must be a string or Uint8Array");
}

function hashPayload(payload: Uint8Array): string {
  return createHash("sha256").update(payload).digest("hex");
}

function identityKey(identity: EventIdentity): string {
  return `${identity.publisher}\u0000${identity.generation}\u0000${identity.seq}`;
}

function parseIdentityKey(key: string): EventIdentity | undefined {
  const parts = key.split("\u0000");
  if (parts.length !== 3) {
    return undefined;
  }
  const seq = Number(parts[2]);
  const generation = Number(parts[1]);
  if (!Number.isSafeInteger(seq) || !Number.isSafeInteger(generation)) {
    return undefined;
  }
  return { publisher: parts[0]!, generation, seq };
}

function describeIdentity(identity: EventIdentity): string {
  return `${identity.publisher}#${identity.seq}@g${identity.generation}`;
}

function ascendingKeys(map: Map<number, unknown>): number[] {
  return [...map.keys()].sort((a, b) => a - b);
}

function buildDeliveredEvent(revision: RevisionId, pending: PendingEvent): DeliveredEvent {
  return Object.freeze({
    revision,
    publisher: pending.identity.publisher,
    generation: pending.identity.generation,
    seq: pending.identity.seq,
    vector: pending.vector,
    payload: new Uint8Array(pending.payload),
    payloadBytes: pending.payloadBytes,
    contentHash: pending.contentHash,
  });
}

/**
 * Causal gaps an event is still waiting on, grouped per source.
 *
 * The same-source prefix `1..seq-1` is always required; the explicit vector can
 * only add requirements, never excuse a local gap. A vector entry `src -> N`
 * means "everything from `src` up to N", so the requirement is the continuous
 * prefix `1..N`.
 */
function missingIntervals(
  state: RevisionState,
  source: SourceState,
  pending: PendingEvent,
): MissingInterval[] {
  const missing: MissingInterval[] = [];
  const self = pending.identity.publisher;
  const sources = new Set<PublisherId>([self, ...Object.keys(pending.vector)]);

  for (const publisher of sources) {
    const requiredUpper =
      publisher === self
        ? Math.max(pending.identity.seq - 1, pending.vector[publisher] ?? 0)
        : pending.vector[publisher] ?? 0;
    if (requiredUpper < 1) {
      continue;
    }
    const sourceState = state.sources.get(publisher);
    if (sourceState === undefined) {
      continue;
    }
    for (const gap of sourceState.covered.gaps(requiredUpper)) {
      missing.push({ source: publisher, fromSeq: gap.from, toSeq: gap.to });
    }
  }

  return missing.sort((a, b) =>
    a.source === b.source ? a.fromSeq - b.fromSeq : a.source < b.source ? -1 : 1,
  );
}
