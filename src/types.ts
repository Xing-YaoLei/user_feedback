/**
 * Shared types for the Raft coordinator.
 *
 * The module is intentionally dependency-free and uses plain JSON-serialisable
 * data so every persistent record can be written to disk as JSON.
 */

export type NodeId = string;

/** A client command is an opaque value interpreted by the supplied reduce function. */
export type Command = unknown;

/** Cluster configuration. During a joint transition voters equals oldVoters ∪ newVoters. */
export interface RaftConfig {
  /** Unique identifier of the configuration (log index of the config entry). */
  id: number;
  voters: NodeId[];
  /** Defined only while a joint (C_old,new) configuration is active. */
  joint?: {
    oldVoters: NodeId[];
    newVoters: NodeId[];
  };
}

export interface LogEntry {
  term: number;
  index: number;
  command: Command;
  /** Configuration entries change the cluster configuration; ordinary entries leave this undefined. */
  config?: RaftConfig;
}

export type Role = 'follower' | 'candidate' | 'leader';

/** Deterministic state reduction supplied by the caller. */
export interface StateMachine<S> {
  /** Initial state, also used when replaying the durable log after a restart. */
  initial(): S;
  reduce(state: S, command: Command, index: number, term: number): S;
}

/* ------------------------------------------------------------------ */
/* Wire messages                                                       */
/* ------------------------------------------------------------------ */

export interface RequestVoteRequest {
  type: 'RequestVote';
  term: number;
  candidateId: NodeId;
  lastLogIndex: number;
  lastLogTerm: number;
}

export interface RequestVoteResponse {
  type: 'RequestVoteResp';
  term: number;
  voterId: NodeId;
  granted: boolean;
}

export interface AppendEntriesRequest {
  type: 'AppendEntries';
  term: number;
  leaderId: NodeId;
  prevLogIndex: number;
  prevLogTerm: number;
  entries: LogEntry[];
  leaderCommit: number;
  /**
   * Heartbeats carry the index the leader needs an acknowledgement for so that
   * read-index quorum confirmation can piggy-back on AppendEntries traffic.
   */
  readBarrier?: number;
  /** Monotonic confirmation round for a linearizable read (ReadIndex). */
  barrierRound?: number;
}

export interface AppendEntriesResponse {
  type: 'AppendEntriesResp';
  term: number;
  followerId: NodeId;
  success: boolean;
  /** Last log index the follower reports (match index on success, conflict hint on failure). */
  matchIndex: number;
  /** Term of the conflicting entry, when known — helps the leader backtrack efficiently. */
  conflictTerm?: number;
  /** Echoes the read barrier index this response acknowledges. */
  readBarrier?: number;
  /** Echoes the confirmation round this response acknowledges. */
  barrierRound?: number;
  /**
   * Set on failure when the follower cannot match `prevLogIndex` because it has
   * already compacted its log through this index. The leader resumes from
   * `snapshotIndex + 1` (or sends a snapshot if it has compacted further).
   */
  snapshotIndex?: number;
}

/**
 * Full state transfer used when the leader has discarded the log prefix a
 * follower needs. The snapshot is self-describing: it fixes the last included
 * entry (index + term, which keeps log matching intact), the membership
 * configuration that was active there — joint configurations included — and
 * the state machine value produced by applying through that entry.
 */
export interface InstallSnapshotRequest {
  type: 'InstallSnapshot';
  term: number;
  leaderId: NodeId;
  /** Last log entry whose effects are contained in `appliedState`. */
  lastIncludedIndex: number;
  lastIncludedTerm: number;
  /** Configuration in force at `lastIncludedIndex` (may carry `joint`). */
  config: RaftConfig;
  /** State machine value after applying every entry through lastIncludedIndex. */
  appliedState: unknown;
  /** Leader commit index when the snapshot was taken. */
  commitIndex: number;
}

export interface InstallSnapshotResponse {
  type: 'InstallSnapshotResp';
  term: number;
  followerId: NodeId;
  success: boolean;
  /** Snapshot boundary the follower holds after the exchange (install or reject). */
  matchIndex: number;
  /** `stale` when the follower had already applied through a later entry. */
  reason?: 'stale';
}

export type RaftMessage =
  | RequestVoteRequest
  | RequestVoteResponse
  | AppendEntriesRequest
  | AppendEntriesResponse
  | InstallSnapshotRequest
  | InstallSnapshotResponse;

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

export class RaftError extends Error {
  readonly code:
    | 'NOT_LEADER'
    | 'DEPOSED'
    | 'CONFIG_BUSY'
    | 'TIMEOUT'
    | 'SHUTDOWN'
    | 'BAD_CONFIG';

  constructor(
    message: string,
    code:
      | 'NOT_LEADER'
      | 'DEPOSED'
      | 'CONFIG_BUSY'
      | 'TIMEOUT'
      | 'SHUTDOWN'
      | 'BAD_CONFIG',
  ) {
    super(message);
    this.name = 'RaftError';
    this.code = code;
  }
}

export function quorumSize(n: number): number {
  return Math.floor(n / 2) + 1;
}

export function sameVoters(a: NodeId[], b: NodeId[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((v, i) => v === sb[i]);
}
