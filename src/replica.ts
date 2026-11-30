/**
 * A single replica of the replicated interest set.
 *
 * ## Semantics
 *
 * State is a grow-only set of *add tokens* plus a grow-only set of
 * *tombstones*. Visibility is derived:
 *
 *   visible interest I  <=>  some token for I exists that no tombstone names.
 *
 * Because state only ever grows and visibility is a pure function of it:
 *   - redelivering the same message changes nothing (idempotent),
 *   - messages may be applied in any order (commutative),
 *   - batching messages differently changes nothing (associative).
 *
 * A retraction names the exact add-token identities the retracting replica had
 * *already observed*. Adds it never observed are not named, so concurrent adds
 * survive. A tombstone wins forever over the add it names, so a late copy of a
 * retracted add is permanently dead.
 *
 * ## History, holes and reclamation
 *
 * Per origin (the replica that *emitted* an operation) a replica tracks a
 * contiguous prefix of incorporated sequence numbers, known ranges above that
 * prefix (its "holes"), a reclaimed floor, and a retained log used to answer
 * peers' increment requests.
 *
 * Tombstones start as *per-token* records. Once every active replica has
 * acknowledged a retraction (contiguous prefix past its sequence number), the
 * per-token tombstones it created are folded into per-origin *dead ranges* — a
 * compact causal summary still sufficient to reject stale additions. Retained
 * log entries below the acknowledged watermark are dropped at the same time.
 */
import type { ApplyOutcome, AddOp, BindOp, BindingValue, IncrementPlan, Op, RetractOp } from "./ops.ts";
import { bindingOutranks } from "./ops.ts";
import type { InterestId, OpId, ReplicaId, SeqRange, SubscriptionId } from "./types.ts";
import { compareOpId, opIdKey, normalizeRanges, rangesCover, unionRanges } from "./types.ts";import type { ReplicaSummary, SourceSummary } from "./summary.ts";
import { coverageOf, makeSourceSummaries, missingRanges } from "./summary.ts";

interface SourceState {
  /** Highest n with all of 1..n incorporated. */
  contiguousThrough: number;
  /** Known ranges above contiguousThrough. */
  holes: SeqRange[];
  /** Reclaimed watermark; retained history at or below it is dropped. */
  floor: number;
  /** Highest sequence ever observed; drives what is still missing. */
  observedMax: number;
  /** Retained operations above the floor, keyed by seq. */
  log: Map<number, Op>;
}

interface TokenRecord {
  readonly id: OpId;
  readonly interest: InterestId;
}

/** A retraction whose per-token tombstones have not yet been folded. */
interface PendingRetraction {
  readonly seq: number;
  readonly targets: readonly OpId[];
}

export interface ReplicaOptions {
  readonly replicaId: ReplicaId;
}

export interface CheckpointSource {
  readonly replicaId: ReplicaId;
  readonly contiguousThrough: number;
  readonly holes: readonly SeqRange[];
  readonly floor: number;
  readonly observedMax: number;
}

/** Materialized snapshot: content, not a replay of every historical op. */
export interface Checkpoint {
  readonly replicaId: ReplicaId;
  /** Per-replica sequence counter, so a crash-restarted identity never reuses
   *  a sequence number it already emitted. */
  readonly nextSeq: number;
  readonly tokens: readonly { readonly id: OpId; readonly interest: InterestId }[];
  /** Per-origin ranges of add identities that are permanently dead. */
  readonly dead: readonly { readonly replicaId: ReplicaId; readonly ranges: readonly SeqRange[] }[];
  /**
   * Resolved subscription → topic bindings. Only the winning binding per
   * subscription is needed: a checkpoint is materialized content, and the
   * selected topic is what every view must agree on.
   */
  readonly bindings: readonly BindingValue[];
  readonly sources: readonly CheckpointSource[];
  readonly retirements: readonly { readonly replicaId: ReplicaId; readonly highWater: number }[];
}

/** Result of a reclamation pass. */
export interface ReclaimResult {
  readonly floors: ReadonlyMap<ReplicaId, number>;
  readonly foldedTombstones: number;
  readonly droppedLogEntries: number;
}

export class Replica {
  readonly replicaId: ReplicaId;
  private nextSeq = 0;
  private readonly sources = new Map<ReplicaId, SourceState>();
  private readonly tokens = new Map<string, TokenRecord>();
  /** Per-token tombstones not yet folded into dead ranges. */
  private readonly tombstones = new Set<string>();
  /** Compact causal summary of retracted add identities, per origin. */
  private readonly dead = new Map<ReplicaId, SeqRange[]>();
  /** Retractions whose tombstones have not yet been folded. */
  private readonly pendingRetractions = new Map<ReplicaId, Map<number, PendingRetraction>>();
  /** Highest seq accepted from an retired identity. */
  private readonly retired = new Map<ReplicaId, number>();
  /** Per-subscription last-writer-wins binding register. */
  private readonly bindings = new Map<SubscriptionId, BindingValue>();

  constructor(opts: ReplicaOptions) {
    if (!opts.replicaId) throw new Error("replicaId is required");
    this.replicaId = opts.replicaId;
    this.source(this.replicaId);
  }

  // -------------------------------------------------------------- internals

  private source(replicaId: ReplicaId): SourceState {
    let s = this.sources.get(replicaId);
    if (!s) {
      s = { contiguousThrough: 0, holes: [], floor: 0, observedMax: 0, log: new Map() };
      this.sources.set(replicaId, s);
    }
    return s;
  }

  private takeSeq(): number {
    return ++this.nextSeq;
  }

  private isIncorporated(replicaId: ReplicaId, seq: number): boolean {
    const src = this.sources.get(replicaId);
    if (!src) return false;
    if (seq <= src.contiguousThrough) return true;
    if (src.log.has(seq)) return true;
    return rangesCover(src.holes, seq);
  }

  private incorporate(replicaId: ReplicaId, seq: number): void {
    const src = this.source(replicaId);
    src.observedMax = Math.max(src.observedMax, seq);
    if (seq <= src.floor) return;
    if (seq <= src.contiguousThrough) return;
    if (rangesCover(src.holes, seq)) return;
    if (seq === src.contiguousThrough + 1) {
      src.contiguousThrough = seq;
      let merged = true;
      while (merged) {
        merged = false;
        src.holes = normalizeRanges(src.holes);
        for (let i = 0; i < src.holes.length; i++) {
          const h = src.holes[i];
          if (h.from === src.contiguousThrough + 1) {
            src.contiguousThrough = h.to;
            src.holes.splice(i, 1);
            merged = true;
            break;
          }
        }
      }
    } else {
      src.holes = unionRanges(src.holes, [{ from: seq, to: seq }]);
    }
  }

  private storeLog(replicaId: ReplicaId, seq: number, op: Op): void {
    const src = this.source(replicaId);
    if (seq <= src.floor) return;
    if (!src.log.has(seq)) src.log.set(seq, op);
  }

  /** True when an add with this identity is permanently dead. */
  private isDead(id: OpId): boolean {
    const key = opIdKey(id);
    if (this.tombstones.has(key)) return true;
    const ranges = this.dead.get(id.replicaId);
    return ranges ? rangesCover(ranges, id.seq) : false;
  }

  private markDead(id: OpId): boolean {
    if (this.isDead(id)) return false;
    this.tombstones.add(opIdKey(id));
    this.tokens.delete(opIdKey(id));
    return true;
  }

  // ---------------------------------------------------------- local actions

  /** Add membership for `interest`; returns the immutable add operation. */
  add(interest: InterestId): AddOp {
    const op: AddOp = {
      kind: "add",
      id: { replicaId: this.replicaId, seq: this.takeSeq() },
      interest,
    };
    this.applyLocal(op);
    return op;
  }

  /**
   * Rebind the stable `subscription` identity to `interest`.
   *
   * Without an explicit `revision`, a causal rebind uses one greater than the
   * newest revision this replica has *observed* for that subscription. A
   * rebind issued after observing a newer binding therefore always carries a
   * strictly higher revision. Callers may pass an explicit higher `revision`
   * to force a later generation; passing one that does not exceed the observed
   * revision is rejected so "later" cannot silently lose to "newer".
   */
  bind(subscription: SubscriptionId, interest: InterestId, revision?: number): BindOp {
    const observed = this.bindings.get(subscription)?.revision ?? 0;
    const nextRevision = revision ?? observed + 1;
    if (nextRevision <= observed) {
      throw new Error(
        `revision ${nextRevision} for subscription ${subscription} must exceed observed ${observed}`,
      );
    }
    const op: BindOp = {
      kind: "bind",
      id: { replicaId: this.replicaId, seq: this.takeSeq() },
      subscription,
      interest,
      revision: nextRevision,
    };
    this.applyLocal(op);
    return op;
  }

  /**
   * Retract every add token this replica has observed for `interest`.
   * Adds not yet observed are untouched, so concurrent adds survive.
   */
  retract(interest: InterestId): RetractOp {
    const targets: OpId[] = [];
    for (const t of this.tokens.values()) {
      if (t.interest === interest && !this.isDead(t.id)) targets.push(t.id);
    }
    targets.sort(compareOpId);
    return this.emitRetraction(targets);
  }

  /** Retract specifically named, already-observed add identities. */
  retractTokens(targets: readonly OpId[]): RetractOp {
    for (const t of targets) {
      if (!this.tokens.has(opIdKey(t)) && !this.isDead(t)) {
        throw new Error(`cannot retract unobserved token ${opIdKey(t)}`);
      }
    }
    return this.emitRetraction([...targets].sort(compareOpId));
  }

  private emitRetraction(targets: readonly OpId[]): RetractOp {
    const op: RetractOp = {
      kind: "retract",
      id: { replicaId: this.replicaId, seq: this.takeSeq() },
      targets,
    };
    this.applyLocal(op);
    return op;
  }

  private applyLocal(op: Op): void {
    const outcome = this.applyEffect(op);
    this.incorporate(op.id.replicaId, op.id.seq);
    if (this.shouldRetain(op, outcome)) this.storeLog(op.id.replicaId, op.id.seq, op);
  }

  private shouldRetain(op: Op, outcome: "applied" | "retracted" | "duplicate"): boolean {
    // Retain retractions (needed to fold later), bindings (a peer may still be
    // missing the sequence even when the selected topic did not change here,
    // and a same-revision tie may need this exact evidence), and effective
    // adds. A dead add is never re-served, so it is not retained.
    if (op.kind === "bind") return true;
    return outcome === "applied" || (op.kind === "retract" && outcome !== "duplicate");
  }

  // ------------------------------------------------------------- replication

  /**
   * Incorporate a remote operation. Accepts duplicates, reordering and late
   * deliveries; `status` reports how it was treated.
   */
  apply(op: Op): ApplyOutcome {
    const origin = op.id.replicaId;
    // A retired identity is dead for every sequence number: it must not be
    // able to influence the set again, whether it replays old ops or sends
    // ones it emitted just before retiring.
    if (this.retired.has(origin)) {
      return { op: op.id, status: "retired-identity" };
    }
    const src = this.sources.get(origin);
    if (src && op.id.seq <= src.floor) {
      return { op: op.id, status: "settled" };
    }
    if (this.isIncorporated(origin, op.id.seq)) {
      // A redelivered add whose identity is dead is reported as retracted so
      // callers can distinguish "never had it" from "killed for good".
      if (op.kind === "add" && this.isDead(op.id)) {
        return { op: op.id, status: "retracted" };
      }
      return { op: op.id, status: "duplicate" };
    }
    const effect = this.applyEffect(op);
    this.incorporate(origin, op.id.seq);
    if (this.shouldRetain(op, effect)) this.storeLog(origin, op.id.seq, op);
    return { op: op.id, status: effect };
  }

  /**
   * Apply the effect of an operation without advancing any summary. Idempotent.
   * Returns `applied` when visible state changed, `duplicate` when nothing did,
   * and `retracted` for an add that is permanently dead.
   */
  private applyEffect(op: Op): "applied" | "retracted" | "duplicate" {
    if (op.kind === "add") {
      if (this.isDead(op.id)) {
        this.tokens.delete(opIdKey(op.id));
        return "retracted";
      }
      const key = opIdKey(op.id);
      if (this.tokens.has(key)) return "duplicate";
      this.tokens.set(key, { id: op.id, interest: op.interest });
      return "applied";
    }
    if (op.kind === "bind") {
      const current = this.bindings.get(op.subscription);
      const candidate: BindingValue = {
        subscription: op.subscription,
        interest: op.interest,
        revision: op.revision,
        id: op.id,
      };
      if (!bindingOutranks(candidate, current)) return "duplicate";
      // Record even when the selected topic is unchanged: the higher revision
      // is evidence a later rebind must outrank, and peers may still need it to
      // break a same-revision tie in our favour.
      this.bindings.set(op.subscription, candidate);
      return "applied";
    }
    let changed = false;
    const pending = this.takePending(op.id.replicaId);
    if (!pending.has(op.id.seq)) {
      pending.set(op.id.seq, { seq: op.id.seq, targets: op.targets });
    }
    for (const target of op.targets) {
      if (this.markDead(target)) changed = true;
      // A retraction is proof that the named add identity exists and is dead,
      // even if we never received that add. Record its sequence so the causal
      // summary does not leave a permanently unfillable hole there.
      this.incorporate(target.replicaId, target.seq);
    }
    return changed ? "applied" : "duplicate";
  }

  private takePending(origin: ReplicaId): Map<number, PendingRetraction> {
    let m = this.pendingRetractions.get(origin);
    if (!m) {
      m = new Map();
      this.pendingRetractions.set(origin, m);
    }
    return m;
  }

  /** Apply a batch; one outcome per operation, in input order. */
  importIncrement(ops: readonly Op[]): ApplyOutcome[] {
    return ops.map((op) => this.apply(op));
  }

  /**
   * Compute exactly the operations `peer` is missing from its causal summary:
   * only retained history the peer does not already cover.
   */
  planIncrement(peer: ReplicaSummary): { ops: Op[]; perSource: IncrementPlan } {
    const ops: Op[] = [];
    const perSource = new Map<ReplicaId, SeqRange[]>();
    for (const [origin, src] of this.sources) {
      if (src.log.size === 0) continue;
      const peerSrc = peer.sources.find((s) => s.replicaId === origin);
      const covered = peerSrc ? coverageOf(peerSrc) : [];
      const have: SeqRange[] = [];
      for (const seq of src.log.keys()) {
        if (seq > src.floor) have.push({ from: seq, to: seq });
      }
      const wanted = missingRanges(normalizeRanges(have), covered);
      if (wanted.length === 0) continue;
      const selected: Op[] = [];
      for (const seq of src.log.keys()) {
        if (seq <= src.floor) continue;
        if (wanted.some((r) => seq >= r.from && seq <= r.to)) {
          const op = src.log.get(seq);
          if (op) selected.push(op);
        }
      }
      selected.sort((a, b) => a.id.seq - b.id.seq);
      ops.push(...selected);
      perSource.set(
        origin,
        normalizeRanges(selected.map((op) => ({ from: op.id.seq, to: op.id.seq }))),
      );
    }
    return { ops, perSource };
  }

  /** Missing ops to send a peer, from that peer's summary. */
  exportIncrement(peer: ReplicaSummary): Op[] {
    return this.planIncrement(peer).ops;
  }

  /**
   * True when this replica *cannot* fully bring `peer` up to date because the
   * peer is behind a reclaimed floor: the history below the floor no longer
   * exists here. Such a peer must bootstrap from a checkpoint instead of
   * receiving an increment, otherwise it could miss a retraction and diverge.
   */
  requiresCheckpoint(peer: ReplicaSummary): boolean {
    for (const [origin, src] of this.sources) {
      if (src.floor === 0) continue;
      const peerSrc = peer.sources.find((s) => s.replicaId === origin);
      const covered = peerSrc ? coverageOf(peerSrc) : [];
      // Any reclaimed sequence the peer does not cover is unsuppliable.
      for (let seq = 1; seq <= src.floor; seq++) {
        if (!rangesCover(covered, seq)) return true;
      }
    }
    return false;
  }

  // ------------------------------------------------------------------ querying

  /** Current visible interest set, sorted and deduplicated. */
  interests(): InterestId[] {
    const out = new Set<InterestId>();
    for (const t of this.tokens.values()) {
      if (!this.isDead(t.id)) out.add(t.interest);
    }
    return [...out].sort();
  }

  has(interest: InterestId): boolean {
    for (const t of this.tokens.values()) {
      if (t.interest === interest && !this.isDead(t.id)) return true;
    }
    return false;
  }

  /**
   * Topics contributed by *subscriptions* alone: one per subscription, each
   * resolving to that subscription's currently selected topic. A subscription
   * can never contribute more than one topic in a view, no matter how many
   * times or where it was rebound.
   */
  subscriptionTopics(): InterestId[] {
    const out = new Set<InterestId>();
    for (const b of this.bindings.values()) out.add(b.interest);
    return [...out].sort();
  }

  /**
   * Selected topic for a subscription, or `undefined` when never bound.
   * Multiple subscriptions may select the same topic; that still counts once.
   */
  topicOf(subscription: SubscriptionId): InterestId | undefined {
    return this.bindings.get(subscription)?.interest;
  }

  /** The winning binding record for a subscription (diagnostics). */
  bindingOf(subscription: SubscriptionId): BindingValue | undefined {
    return this.bindings.get(subscription);
  }

  /** Every subscription this view has a binding for, sorted. */
  subscriptions(): SubscriptionId[] {
    return [...this.bindings.keys()].sort();
  }

  /**
   * Full selected view: add-token topics plus one resolved topic per
   * subscription, deduplicated. This is "topics selected by this view".
   */
  selectedTopics(): InterestId[] {
    const out = new Set<InterestId>(this.interests());
    for (const b of this.bindings.values()) out.add(b.interest);
    return [...out].sort();
  }

  /** True when `interest` is selected by a token or a subscription. */
  selects(interest: InterestId): boolean {
    if (this.has(interest)) return true;
    for (const b of this.bindings.values()) if (b.interest === interest) return true;
    return false;
  }

  /** Number of live bindings (one per bound subscription). */
  bindingCount(): number {
    return this.bindings.size;
  }

  /** Live (non-retracted) membership tokens. */
  liveTokenCount(): number {
    let n = 0;
    for (const t of this.tokens.values()) if (!this.isDead(t.id)) n++;
    return n;
  }

  /** Per-token tombstones still retained (folded ones are not counted). */
  retainedTombstoneCount(): number {
    return this.tombstones.size;
  }

  /** Per-record history retained for peers (log entries above the floor). */
  retainedOpCount(): number {
    let n = 0;
    for (const [, s] of this.sources) n += s.log.size;
    return n;
  }

  /** Highest contiguous sequence incorporated for an origin. */
  contiguousFor(origin: ReplicaId): number {
    const src = this.sources.get(origin);
    return src ? Math.max(src.contiguousThrough, src.floor) : 0;
  }

  /** Highest sequence ever observed from an origin. */
  observedFor(origin: ReplicaId): number {
    const src = this.sources.get(origin);
    return src ? src.observedMax : 0;
  }

  /**
   * Sequence ranges this replica still lacks per origin: everything up to the
   * highest sequence it has ever observed that it does not cover.
   */
  missing(): Map<ReplicaId, SeqRange[]> {
    const out = new Map<ReplicaId, SeqRange[]>();
    for (const [origin, src] of this.sources) {
      if (src.observedMax === 0) continue;
      const want = normalizeRanges([{ from: 1, to: src.observedMax }]);
      const have = coverageOf({
        replicaId: origin,
        contiguousThrough: src.contiguousThrough,
        holes: src.holes,
        floor: src.floor,
      });
      const miss = missingRanges(want, have);
      if (miss.length > 0) out.set(origin, miss);
    }
    return out;
  }

  /** Causal summary to share with peers. */
  summary(): ReplicaSummary {
    return {
      replicaId: this.replicaId,
      sources: makeSourceSummaries(
        Array.from(this.sources.entries()).map(([replicaId, s]) => ({
          replicaId,
          contiguousThrough: Math.max(s.contiguousThrough, s.floor),
          holes: s.holes,
          floor: s.floor,
        })),
      ),
      retirements: Array.from(this.retired.entries())
        .map(([replicaId, highWater]) => ({ replicaId, highWater }))
        .sort((a, b) => (a.replicaId < b.replicaId ? -1 : 1)),
    };
  }

  sourceSummary(origin: ReplicaId): SourceSummary | undefined {
    return this.summary().sources.find((s) => s.replicaId === origin);
  }

  /** Latest sequence emitted by this replica. */
  localHighWater(): number {
    return this.nextSeq;
  }

  // --------------------------------------------------------------- retirement

  /**
   * Permanently invalidate an identity: operations it might still carry for
   * sequence numbers <= `highWater` are refused. Used when a replica retires,
   * and again when that replica returns under a brand-new identity so the old
   * identity's in-flight messages stay invalid.
   */
  retireIdentity(replicaId: ReplicaId, highWater: number): void {
    const prev = this.retired.get(replicaId) ?? 0;
    this.retired.set(replicaId, Math.max(prev, highWater));
    const src = this.sources.get(replicaId);
    if (src) {
      for (const seq of Array.from(src.log.keys())) if (seq <= highWater) src.log.delete(seq);
      src.floor = Math.max(src.floor, highWater);
      src.contiguousThrough = Math.max(src.contiguousThrough, highWater);
      src.holes = normalizeRanges(src.holes.filter((r) => r.to > highWater));
    }
    // Retractions from a dead identity can never be folded later by an
    // incremental exchange; fold their tombstones now so nothing leaks. This
    // also applies when no source summary was ever created for that identity.
    const pending = this.pendingRetractions.get(replicaId);
    if (pending) {
      for (const [, retraction] of pending) {
        for (const target of retraction.targets) this.foldTombstone(target);
      }
      this.pendingRetractions.delete(replicaId);
    }
  }

  /** Retirement notices this replica holds (diagnostics). */
  retirementNotices(): Map<ReplicaId, number> {
    return new Map(this.retired);
  }

  // ----------------------------------------------------------------- checkpoints

  /** Materialized snapshot for a replica that reintegrates from scratch. */
  checkpoint(): Checkpoint {
    const dead = new Map<ReplicaId, SeqRange[]>();
    for (const [origin, ranges] of this.dead) dead.set(origin, [...ranges]);
    for (const key of this.tombstones) {
      const id = parseKey(key);
      dead.set(id.replicaId, unionRanges(dead.get(id.replicaId) ?? [], [{ from: id.seq, to: id.seq }]));
    }
    return {
      replicaId: this.replicaId,
      nextSeq: this.nextSeq,
      tokens: [...this.tokens.values()].map((t) => ({ id: t.id, interest: t.interest })),
      bindings: [...this.bindings.values()].map((b) => ({
        subscription: b.subscription,
        interest: b.interest,
        revision: b.revision,
        id: b.id,
      })),
      dead: Array.from(dead.entries()).map(([replicaId, ranges]) => ({
        replicaId,
        ranges: normalizeRanges(ranges),
      })),
      sources: Array.from(this.sources.entries()).map(([replicaId, s]) => ({
        replicaId,
        contiguousThrough: s.contiguousThrough,
        holes: s.holes,
        floor: s.floor,
        observedMax: s.observedMax,
      })),
      retirements: Array.from(this.retired.entries()).map(([replicaId, highWater]) => ({
        replicaId,
        highWater,
      })),
    };
  }

  /**
   * Start a *new* identity from a checkpoint's materialized content. Messages
   * still travelling under the checkpoint's old identity stay invalid because
   * retirement notices are carried over (and the caller may add more).
   */
  static fromCheckpoint(checkpoint: Checkpoint, newReplicaId: ReplicaId): Replica {
    const replica = new Replica({ replicaId: newReplicaId });
    // A restarted identity keeps its own counter; a brand-new identity starts
    // from scratch, since its history under the old identity is settled.
    if (newReplicaId === checkpoint.replicaId) {
      replica.nextSeq = checkpoint.nextSeq;
    }
    for (const t of checkpoint.tokens) {
      replica.tokens.set(opIdKey(t.id), { id: t.id, interest: t.interest });
    }
    for (const d of checkpoint.dead) {
      replica.dead.set(d.replicaId, normalizeRanges(d.ranges));
    }
    // The checkpoint stores only the resolved winner per subscription. Import
    // it through the same ordering used by incremental replay, so a checkpoint
    // and a log replay always select the same topic.
    for (const b of checkpoint.bindings ?? []) {
      const current = replica.bindings.get(b.subscription);
      if (bindingOutranks(b, current)) replica.bindings.set(b.subscription, { ...b });
    }
    for (const s of checkpoint.sources) {
      replica.sources.set(s.replicaId, {
        contiguousThrough: s.contiguousThrough,
        holes: normalizeRanges(s.holes),
        floor: s.floor,
        observedMax: s.observedMax,
        log: new Map(),
      });
    }
    replica.source(newReplicaId);
    for (const r of checkpoint.retirements) {
      replica.retireIdentity(r.replicaId, r.highWater);
    }
    return replica;
  }

  // ---------------------------------------------------------------- reclamation

  /** Fold one add identity into the compact dead-range summary. */
  private foldTombstone(id: OpId): void {
    this.tombstones.delete(opIdKey(id));
    this.tokens.delete(opIdKey(id));
    this.dead.set(
      id.replicaId,
      unionRanges(this.dead.get(id.replicaId) ?? [], [{ from: id.seq, to: id.seq }]),
    );
  }

  /**
   * Advance reclamation to the given per-origin watermark, which must be one
   * *every active replica* has acknowledged contiguously (the caller derives it
   * from the active roster; see `Cluster.collectGarbage`).
   *
   * For every retraction at or below its origin's watermark:
   *   - its per-token tombstones are folded into per-origin dead ranges,
   *   - the dead tokens are removed, and
   *   - retained log entries at or below the watermark are dropped.
   */
  reclaimTo(safe: ReadonlyMap<ReplicaId, number>): ReclaimResult {
    const floors = new Map<ReplicaId, number>();
    let folded = 0;
    let dropped = 0;

    for (const [origin, src] of this.sources) {
      const target = safe.get(origin);
      if (target === undefined) continue;
      // The watermark must be one every active replica has acknowledged, so it
      // is already within this replica's contiguous prefix; never exceed it.
      const limit = Math.min(target, src.contiguousThrough);
      if (limit <= src.floor) continue;

      // Only fold retractions whose sequence the watermark genuinely covers.
      // `safe` is the all-active acknowledgement level, so `limit === target`
      // here for any origin contributing to the watermark; still, guard on the
      // raw `target` so a lagging source can never fold unacknowledged work.
      const pending = this.pendingRetractions.get(origin);
      if (pending) {
        for (const [seq, retraction] of pending) {
          if (seq > target) continue;
          for (const t of retraction.targets) {
            if (this.tombstones.has(opIdKey(t))) folded++;
            this.foldTombstone(t);
          }
          pending.delete(seq);
        }
        if (pending.size === 0) this.pendingRetractions.delete(origin);
      }

      for (const seq of Array.from(src.log.keys())) {
        if (seq <= limit) {
          src.log.delete(seq);
          dropped++;
        }
      }
      src.floor = limit;
      floors.set(origin, limit);
    }

    return { floors, foldedTombstones: folded, droppedLogEntries: dropped };
  }

  /** Retained compact dead ranges for an origin (diagnostics). */
  deadRanges(origin: ReplicaId): readonly SeqRange[] {
    return this.dead.get(origin) ?? [];
  }

  /** Per-token tombstones remaining (diagnostics). */
  tombstoneSnapshot(): string[] {
    return [...this.tombstones].sort();
  }

  /** Retained log entries for an origin (diagnostics). */
  logSeqs(origin: ReplicaId): number[] {
    const src = this.sources.get(origin);
    return src ? [...src.log.keys()].sort((a, b) => a - b) : [];
  }
}

function parseKey(key: string): OpId {
  const hash = key.lastIndexOf("#");
  return { replicaId: key.slice(0, hash), seq: Number(key.slice(hash + 1)) };
}
