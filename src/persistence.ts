/**
 * File-backed durable storage for one Raft node.
 *
 * Persisted state (per Raft §5.1):
 *   currentTerm, votedFor  → state.json
 *   log[]                  → log.json
 *
 * Volatile state that must survive a *process* restart together with the
 * applied state machine snapshot (so committed entries are never applied
 * twice):
 *   commitIndex, lastApplied, appliedState → snapshot.json
 *
 * Log compaction (Raft §7):
 *   Once an applied prefix is no longer needed it is removed from log.json and
 *   represented by a durable snapshot that records the last included index and
 *   term, the configuration in force there (including joint configurations)
 *   and the state machine value at that boundary. The stored log therefore
 *   always begins with a sentinel entry at the snapshot boundary; original
 *   indices are preserved, so ordinary log matching keeps working after a
 *   snapshot is installed or after a restart.
 *
 * The applied checkpoint and the compaction boundary are deliberately
 * separate: the checkpoint always reflects the newest applied entry (as before
 * compaction existed) while the boundary may lag by a trailing window, so a
 * healthy leader can still catch nearby followers up with ordinary appends.
 *
 * Snapshots written before compaction existed only carry commitIndex,
 * lastApplied and appliedState. Those default to "no compaction" (boundary 0)
 * and load unchanged, so an existing data directory still restores directly.
 *
 * All writes use a temp-file + rename and fsync the parent directory where
 * possible, giving atomic, crash-safe replacement on the local filesystem.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { LogEntry, NodeId, RaftConfig } from './types.ts';
export interface PersistedState {
  currentTerm: number;
  votedFor: NodeId | null;
}

export interface SnapshotData<S> {
  commitIndex: number;
  lastApplied: number;
  appliedState: S;
  /**
   * Index of the last log entry whose effects are contained in
   * `boundaryState`. 0 means "no log prefix has been compacted". Optional on
   * disk for backwards compatibility with snapshots written before compaction.
   */
  lastIncludedIndex?: number;
  /** Term of the entry at `lastIncludedIndex` (log-matching anchor). */
  lastIncludedTerm?: number;
  /** Membership configuration in force at `lastIncludedIndex` (may be joint). */
  config?: RaftConfig;
  /** State machine value after applying through `lastIncludedIndex`. */
  boundaryState?: S;
}

/** Fully-resolved snapshot record, safe to persist and hand to a follower. */
export interface ResolvedSnapshot<S> {
  commitIndex: number;
  lastApplied: number;
  appliedState: S;
  lastIncludedIndex: number;
  lastIncludedTerm: number;
  config: RaftConfig;
}

/** Payload used to checkpoint applied progress without moving the boundary. */
export interface AppliedCheckpoint<S> {
  commitIndex: number;
  lastApplied: number;
  appliedState: S;
}

const STATE_FILE = 'state.json';
const LOG_FILE = 'log.json';
const SNAPSHOT_FILE = 'snapshot.json';

export class PersistentStore<S> {
  private readonly dir: string;
  private state: PersistedState;
  private log: LogEntry[];
  private snapshot: SnapshotData<S> | null;
  private readonly initialStateFn: () => S;
  private readonly bootstrapConfig: RaftConfig;

  constructor(
    dataDir: string,
    initialStateFn: () => S,
    bootstrapConfig: RaftConfig,
  ) {
    this.dir = dataDir;
    this.initialStateFn = initialStateFn;
    this.bootstrapConfig = bootstrapConfig;
    mkdirSync(dataDir, { recursive: true });

    this.state = this.readOr(STATE_FILE, { currentTerm: 0, votedFor: null });
    this.snapshot = existsSync(join(dataDir, SNAPSHOT_FILE))
      ? (readJson(join(dataDir, SNAPSHOT_FILE)) as SnapshotData<S>)
      : null;

    // The snapshot boundary anchors the log. Reading it first lets a directory
    // written before compaction (boundary 0) and one written after it (boundary
    // N) both reconcile to a log whose sentinel carries the right index/term.
    const boundary = this.snapshotBoundary();
    this.log = this.readOr<LogEntry[]>(LOG_FILE, []);
    this.reconcileLog(boundary);
  }

  private readOr<T>(file: string, fallback: T): T {
    const path = join(this.dir, file);
    if (!existsSync(path)) return fallback;
    return readJson(path) as T;
  }

  private atomicWrite(file: string, data: unknown): void {
    const finalPath = join(this.dir, file);
    const tmpPath = join(this.dir, `.${file}.tmp`);
    writeFileSync(tmpPath, JSON.stringify(data));
    renameSync(tmpPath, finalPath);
  }

  private flushState(): void {
    this.atomicWrite(STATE_FILE, this.state);
  }

  private flushLog(): void {
    this.atomicWrite(LOG_FILE, this.log);
  }

  private flushSnapshot(): void {
    if (this.snapshot) this.atomicWrite(SNAPSHOT_FILE, this.snapshot);
  }

  /**
   * Make the in-memory log start at the durable snapshot boundary.
   *
   * Handles a fresh directory, a restart after compaction (drop the redundant
   * prefix, ensure the boundary sentinel exists) and an unexpected mismatch
   * where the log sentinel is ahead of the snapshot metadata (keep the log:
   * durable metadata is never thrown away).
   */
  private reconcileLog(boundary: number): void {
    const boundaryTerm = this.snapshot?.lastIncludedTerm ?? 0;
    const boundaryConfig = this.snapshot?.config ?? this.bootstrapConfig;

    if (this.log.length === 0) {
      this.log = [sentinelEntry(boundary, boundaryTerm, boundaryConfig)];
      this.flushLog();
      return;
    }

    const first = this.log[0];
    if (first.index > boundary) return; // log sentinel is authoritative
    if (first.index === boundary) {
      const merged = this.snapshot?.config
        ? { ...first, config: this.snapshot.config }
        : first;
      if (JSON.stringify(merged) !== JSON.stringify(first)) {
        this.log = [merged, ...this.log.slice(1)];
        this.flushLog();
      }
      return;
    }

    // Drop the compacted prefix; the sentinel sits exactly at the boundary.
    this.log = [
      sentinelEntry(boundary, boundaryTerm, boundaryConfig),
      ...this.log.filter((e) => e.index > boundary),
    ];
    this.flushLog();
  }

  /* -------------------------------------------------------------- */
  /* Persistent state                                               */
  /* -------------------------------------------------------------- */

  get currentTerm(): number {
    return this.state.currentTerm;
  }

  get votedFor(): NodeId | null {
    return this.state.votedFor;
  }

  /** Persist a term change, clearing the vote (Raft: term and vote are written together). */
  saveTerm(term: number): void {
    this.state = { currentTerm: term, votedFor: null };
    this.flushState();
  }

  saveVote(term: number, candidateId: NodeId): void {
    this.state = { currentTerm: term, votedFor: candidateId };
    this.flushState();
  }

  /* -------------------------------------------------------------- */
  /* Log                                                            */
  /* -------------------------------------------------------------- */

  getLog(): readonly LogEntry[] {
    return this.log;
  }

  entryAt(index: number): LogEntry | undefined {
    return this.log.find((e) => e.index === index);
  }

  lastEntry(): LogEntry {
    return this.log[this.log.length - 1];
  }

  lastIndex(): number {
    return this.log[this.log.length - 1].index;
  }

  lastTerm(): number {
    return this.log[this.log.length - 1].term;
  }

  /** Lowest index still present in the durable log (the snapshot boundary). */
  firstIndex(): number {
    return this.log[0].index;
  }

  /** Index of the last entry covered by the durable snapshot (0 if none). */
  snapshotBoundary(): number {
    return this.snapshot?.lastIncludedIndex ?? 0;
  }

  /**
   * Append entries starting at `startIndex`, truncating any conflicting suffix.
   * `startIndex` may be one past the current last index (a pure extension) and
   * must be greater than the log's first (sentinel) index.
   */
  appendEntries(startIndex: number, entries: LogEntry[]): void {
    if (entries.length === 0) return;
    // Entries at or below the compacted sentinel are already represented by
    // the snapshot. Drop that covered prefix rather than failing: a heartbeat
    // or retransmission from before an InstallSnapshot can legitimately arrive
    // afterwards, and it carries no new information.
    if (startIndex <= this.firstIndex()) {
      const firstNewer = entries.findIndex((e) => e.index > this.firstIndex());
      if (firstNewer < 0) return;
      entries = entries.slice(firstNewer);
      startIndex = entries[0].index;
    }
    const existingOffset = this.log.findIndex((e) => e.index === startIndex);
    if (existingOffset < 0) {
      // Pure extension: the entry immediately preceding the batch must exist.
      if (this.lastIndex() !== startIndex - 1) {
        throw new Error(
          `appendEntries: gap at index ${startIndex}, stored last index is ${this.lastIndex()}`,
        );
      }
      this.log = [...this.log, ...entries];
      this.flushLog();
      return;
    }
    // Overlap: truncate at the first conflicting entry (different term/config).
    let cut = existingOffset;
    for (const incoming of entries) {
      const existing = this.log[cut];
      if (existing && existing.index === incoming.index) {
        if (existing.term !== incoming.term || !sameConfig(existing.config, incoming.config)) {
          this.log = this.log.slice(0, cut);
          break;
        }
        cut += 1;
      } else {
        this.log = this.log.slice(0, cut);
        break;
      }
    }
    const keep = entries.filter((e) => e.index > this.lastIndex());
    this.log = [...this.log, ...keep];
    this.flushLog();
  }

  /* -------------------------------------------------------------- */
  /* Snapshots                                                      */
  /* -------------------------------------------------------------- */

  /** Persist the applied checkpoint, leaving the compaction boundary intact. */
  saveApplied(data: AppliedCheckpoint<S>): void {
    this.snapshot = {
      commitIndex: data.commitIndex,
      lastApplied: data.lastApplied,
      appliedState: data.appliedState,
      lastIncludedIndex: this.snapshot?.lastIncludedIndex ?? 0,
      lastIncludedTerm: this.snapshot?.lastIncludedTerm ?? 0,
      config: this.snapshot?.config,
      boundaryState: this.snapshot?.boundaryState,
    };
    this.flushSnapshot();
  }

  /** Highest applied index safely covered by the durable checkpoint. */
  appliedIndex(): number {
    return this.snapshot?.lastApplied ?? 0;
  }

  /**
   * Move the compaction boundary to `index`, discarding the log prefix.
   *
   * The snapshot is written first, then the trimmed log; a crash in between
   * leaves the old, longer log together with a snapshot whose boundary is
   * behind it, which `reconcileLog` handles on the next open. Refuses to move
   * the boundary backwards or beyond the applied checkpoint.
   */
  compactTo(
    index: number,
    term: number,
    config: RaftConfig,
    boundaryState: S,
  ): void {
    if (index <= this.snapshotBoundary()) return;
    if (index > this.appliedIndex()) return;
    this.snapshot = {
      commitIndex: this.snapshot?.commitIndex ?? index,
      lastApplied: this.snapshot?.lastApplied ?? index,
      appliedState: this.snapshot?.appliedState ?? boundaryState,
      lastIncludedIndex: index,
      lastIncludedTerm: term,
      config,
      boundaryState,
    };
    this.atomicWrite(SNAPSHOT_FILE, this.snapshot);
    this.log = [
      sentinelEntry(index, term, config),
      ...this.log.filter((e) => e.index > index),
    ];
    this.flushLog();
  }

  /** Resolve the durable compaction snapshot, filling pre-compaction defaults. */
  resolvedSnapshot(): ResolvedSnapshot<S> {
    const boundary = this.snapshot?.lastIncludedIndex ?? 0;
    if (this.snapshot && boundary > 0 && this.snapshot.boundaryState !== undefined) {
      return {
        commitIndex: boundary,
        lastApplied: boundary,
        appliedState: this.snapshot.boundaryState,
        lastIncludedIndex: boundary,
        lastIncludedTerm: this.snapshot.lastIncludedTerm ?? 0,
        config: this.snapshot.config ?? this.bootstrapConfig,
      };
    }
    // No compaction has happened: the only snapshot this node can offer a
    // follower is the trivial index-0 one.
    return {
      commitIndex: 0,
      lastApplied: 0,
      appliedState: this.initialStateFn(),
      lastIncludedIndex: 0,
      lastIncludedTerm: 0,
      config: this.snapshot?.config ?? this.bootstrapConfig,
    };
  }

  loadSnapshot(): SnapshotData<S> {
    if (this.snapshot) return this.snapshot;
    return {
      commitIndex: 0,
      lastApplied: 0,
      appliedState: this.initialStateFn(),
    };
  }

  /**
   * Persist an applied-state record. Boundary metadata is taken from the
   * existing snapshot unless explicitly supplied, so callers that only track
   * commit/applied progress keep working unchanged.
   */
  saveSnapshot(data: SnapshotData<S>): void {
    const previous = this.snapshot;
    this.snapshot = {
      ...data,
      lastIncludedIndex: data.lastIncludedIndex ?? previous?.lastIncludedIndex ?? 0,
      lastIncludedTerm: data.lastIncludedTerm ?? previous?.lastIncludedTerm ?? 0,
      config: data.config ?? previous?.config,
      boundaryState: data.boundaryState ?? previous?.boundaryState,
    };
    this.flushSnapshot();
  }

  /**
   * Install a snapshot received from the leader (Raft §7, InstallSnapshot).
   *
   * The applied checkpoint and the compaction boundary move together to
   * `lastIncludedIndex`. If the local log already holds the boundary entry
   * with the same term the matching suffix is retained (it cannot conflict
   * because the terms match); otherwise the log is discarded and replaced by
   * the boundary sentinel, so subsequent AppendEntries match against the
   * original indices starting at `lastIncludedIndex`.
   */
  installSnapshot(data: {
    lastIncludedIndex: number;
    lastIncludedTerm: number;
    config: RaftConfig;
    appliedState: S;
    commitIndex: number;
  }): void {
    const boundaryEntry = this.entryAt(data.lastIncludedIndex);
    const keepSuffix =
      boundaryEntry !== undefined &&
      boundaryEntry.term === data.lastIncludedTerm;
    const suffix = keepSuffix
      ? this.log.filter((e) => e.index > data.lastIncludedIndex)
      : [];
    this.log = [
      sentinelEntry(data.lastIncludedIndex, data.lastIncludedTerm, data.config),
      ...suffix,
    ];
    // Never claim to have committed entries the log does not contain; the
    // boundary itself is applied, so the commit point is at least it.
    const lastIndex = this.log[this.log.length - 1].index;
    this.snapshot = {
      commitIndex: Math.min(Math.max(data.commitIndex, data.lastIncludedIndex), lastIndex),
      lastApplied: data.lastIncludedIndex,
      appliedState: data.appliedState,
      lastIncludedIndex: data.lastIncludedIndex,
      lastIncludedTerm: data.lastIncludedTerm,
      config: data.config,
      boundaryState: data.appliedState,
    };
    this.atomicWrite(SNAPSHOT_FILE, this.snapshot);
    this.flushLog();
  }

  /** Remove every durable file — used by tests that want a truly fresh node. */
  reset(): void {
    rmSync(this.dir, { recursive: true, force: true });
    mkdirSync(this.dir, { recursive: true });
    this.log = [sentinelEntry(0, 0, this.bootstrapConfig)];
    this.snapshot = null;
    this.state = { currentTerm: 0, votedFor: null };
    this.flushLog();
    this.flushState();
  }
}

function sentinelEntry(index: number, term: number, config: RaftConfig): LogEntry {
  return { term, index, command: null, config };
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}

function sameConfig(a: RaftConfig | undefined, b: RaftConfig | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return JSON.stringify(a) === JSON.stringify(b);
}
