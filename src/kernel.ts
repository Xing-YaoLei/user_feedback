import { RealScheduler, type Scheduler } from './scheduler.ts';

export type BranchKind = 'send' | 'recv';

export interface SendBranchSpec<T = unknown> {
  kind: 'send';
  channel: Channel<T>;
  payload: T;
}

export interface RecvBranchSpec<T = unknown> {
  kind: 'recv';
  channel: Channel<T>;
}

export type BranchSpec<T = unknown> = SendBranchSpec<T> | RecvBranchSpec<T>;

/**
 * The single decision delivered to an operation. A committed select learns
 * exactly one winning branch; both parties of a pair learn outcomes derived
 * from the same commit.
 */
export type SelectOutcome =
  | { status: 'committed'; branchIndex: number; value?: unknown }
  | { status: 'cancelled' }
  | { status: 'deadline' }
  | { status: 'failed'; reason: 'all-branches-closed' };

/** Non-fatal problem observed by the kernel (e.g. a listener threw). */
export interface Diagnostic {
  kind: 'notify-error';
  opId: number;
  error: unknown;
}

export interface SelectOptions {
  /** Absolute time on the kernel's scheduler at which the operation expires. */
  deadline?: number;
}

export interface OperationHandle {
  /** Registration sequence number of the operation. */
  readonly id: number;
  /** Resolves with the operation's single outcome. */
  readonly promise: Promise<SelectOutcome>;
  /**
   * Withdraw the whole operation if it is still pending.
   * Returns false when the operation had already been settled.
   */
  cancel(): boolean;
  /**
   * Register a listener invoked synchronously when the operation settles.
   * Listeners may synchronously register new operations; a throwing listener
   * is recorded as a diagnostic and never rolls back a commit nor blocks the
   * peer's notification.
   */
  onSettled(listener: (outcome: SelectOutcome) => void): void;
}

interface Branch {
  op: OpRecord;
  index: number;
  kind: BranchKind;
  channel: Channel<any>;
  /** Snapshot of the send payload, taken at registration time. */
  payload: unknown;
  alive: boolean;
}

interface OpRecord {
  /** Registration sequence number. */
  id: number;
  branches: Branch[];
  state: 'pending' | 'settled';
  outcome: SelectOutcome | null;
  cancelTimer: (() => void) | null;
  resolve: (outcome: SelectOutcome) => void;
  listeners: Array<(outcome: SelectOutcome) => void>;
}

function compareKeys(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

/**
 * Zero-buffer rendezvous kernel.
 *
 * Sends and receives — whether standalone or as branches of a multi-branch
 * select — are one uniform operation model. An operation completes only
 * when one of its send branches pairs with a receive branch of a *different*
 * operation on the same channel (or vice versa). Pairing is deterministic:
 * among all feasible pairs, the kernel sorts by
 *   1. the smaller of the two operations' registration numbers,
 *   2. the larger of the two registration numbers,
 *   3. the branch index of the earlier-registered operation,
 *   4. the branch index of the later-registered operation,
 * and commits the foremost pair. A commit atomically fixes both winning
 * branches and withdraws every other branch of both operations *before*
 * either caller is notified.
 */
export class Kernel {
  private seq = 0;
  private channelSeq = 0;
  private readonly live = new Set<Branch>();
  private readonly pending = new Set<OpRecord>();
  private readonly scheduler: Scheduler;
  private readonly report: (diagnostic: Diagnostic) => void;

  constructor(
    options: {
      scheduler?: Scheduler;
      onDiagnostic?: (diagnostic: Diagnostic) => void;
    } = {},
  ) {
    this.scheduler = options.scheduler ?? new RealScheduler();
    this.report = options.onDiagnostic ?? (() => {});
  }

  /** Number of operations still waiting for an outcome. */
  get pendingOperationCount(): number {
    return this.pending.size;
  }

  /** Number of branches still registered and matchable. */
  get liveBranchCount(): number {
    return this.live.size;
  }

  channel<T>(): Channel<T> {
    this.channelSeq += 1;
    return new Channel<T>(this.channelSeq, this);
  }

  /**
   * Register one operation with one or more branches. Send payloads are
   * snapshotted (structuredClone) at this moment. Registration immediately
   * runs the matching loop, so an operation may settle before this call
   * returns.
   */
  select(specs: Array<BranchSpec<any>>, options: SelectOptions = {}): OperationHandle {
    if (specs.length === 0) {
      throw new TypeError('select: at least one branch is required');
    }
    this.seq += 1;
    let resolveFn: (outcome: SelectOutcome) => void = () => {};
    const promise = new Promise<SelectOutcome>((resolve) => {
      resolveFn = resolve;
    });
    const op: OpRecord = {
      id: this.seq,
      branches: [],
      state: 'pending',
      outcome: null,
      cancelTimer: null,
      resolve: resolveFn,
      listeners: [],
    };
    specs.forEach((spec, index) => {
      if (spec.kind !== 'send' && spec.kind !== 'recv') {
        throw new TypeError(`select: unknown branch kind at index ${index}`);
      }
      const branch: Branch = {
        op,
        index,
        kind: spec.kind,
        channel: spec.channel,
        payload: spec.kind === 'send' ? structuredClone(spec.payload) : undefined,
        alive: !spec.channel.closed,
      };
      op.branches.push(branch);
      if (branch.alive) this.live.add(branch);
    });
    const handle = new SelectHandle(this, op, promise);

    if (!op.branches.some((branch) => branch.alive)) {
      // Every branch sits on an already-closed channel: the select ends now.
      this.withdraw(op);
      this.notify(op, { status: 'failed', reason: 'all-branches-closed' });
      return handle;
    }

    this.pending.add(op);
    if (options.deadline !== undefined) {
      op.cancelTimer = this.scheduler.schedule(options.deadline, () => this.expire(op));
    }
    this.settle();
    return handle;
  }

  /** Internal: used by OperationHandle.cancel(). */
  cancelRecord(op: OpRecord): boolean {
    if (op.state !== 'pending') return false;
    this.withdraw(op);
    this.notify(op, { status: 'cancelled' });
    return true;
  }

  /** Internal: used by OperationHandle.onSettled(). */
  addListener(op: OpRecord, listener: (outcome: SelectOutcome) => void): void {
    if (op.state === 'settled' && op.outcome !== null) {
      try {
        listener(op.outcome);
      } catch (error) {
        this.report({ kind: 'notify-error', opId: op.id, error });
      }
      return;
    }
    op.listeners.push(listener);
  }

  /** Internal: used by Channel.close(). */
  closeChannel(channel: Channel<any>): void {
    if (channel.closed) return;
    channel.closed = true;
    const affected = new Set<OpRecord>();
    const doomed: Branch[] = [];
    for (const branch of this.live) {
      if (branch.channel !== channel) continue;
      branch.alive = false;
      doomed.push(branch);
      affected.add(branch.op);
    }
    for (const branch of doomed) {
      this.live.delete(branch);
    }
    // Closing a channel only fails that channel's branches; an operation
    // with surviving branches elsewhere stays matchable. It ends only when
    // every branch has failed.
    for (const op of affected) {
      if (op.state === 'pending' && !op.branches.some((branch) => branch.alive)) {
        this.withdraw(op);
        this.notify(op, { status: 'failed', reason: 'all-branches-closed' });
      }
    }
  }

  private expire(op: OpRecord): void {
    if (op.state !== 'pending') return;
    this.withdraw(op);
    this.notify(op, { status: 'deadline' });
  }

  /**
   * Phase 1 of settling: fix the state and withdraw every branch of the
   * operation without notifying anyone yet.
   */
  private withdraw(op: OpRecord): void {
    op.state = 'settled';
    for (const branch of op.branches) {
      if (branch.alive) {
        branch.alive = false;
        this.live.delete(branch);
      }
    }
    if (op.cancelTimer !== null) {
      op.cancelTimer();
      op.cancelTimer = null;
    }
    this.pending.delete(op);
  }

  /**
   * Phase 2 of settling: deliver the already-fixed outcome. Listener
   * exceptions become diagnostics; they never roll the outcome back.
   */
  private notify(op: OpRecord, outcome: SelectOutcome): void {
    op.outcome = outcome;
    try {
      op.resolve(outcome);
    } catch (error) {
      this.report({ kind: 'notify-error', opId: op.id, error });
    }
    for (const listener of op.listeners) {
      try {
        listener(outcome);
      } catch (error) {
        this.report({ kind: 'notify-error', opId: op.id, error });
      }
    }
  }

  /** Matching loop: commit the foremost feasible pair until none remain. */
  private settle(): void {
    for (;;) {
      const pair = this.findBestPair();
      if (pair === null) return;
      const [sendBranch, recvBranch] = pair;
      const sendOp = sendBranch.op;
      const recvOp = recvBranch.op;
      const sendOutcome: SelectOutcome = {
        status: 'committed',
        branchIndex: sendBranch.index,
      };
      const recvOutcome: SelectOutcome = {
        status: 'committed',
        branchIndex: recvBranch.index,
        value: sendBranch.payload,
      };
      // Atomic commit: both winning branches are decided and every other
      // branch of both operations is withdrawn before any caller is told.
      this.withdraw(sendOp);
      this.withdraw(recvOp);
      // Notify in registration order. Listeners may synchronously register
      // new operations; those are matched by this loop's next iterations.
      if (sendOp.id <= recvOp.id) {
        this.notify(sendOp, sendOutcome);
        this.notify(recvOp, recvOutcome);
      } else {
        this.notify(recvOp, recvOutcome);
        this.notify(sendOp, sendOutcome);
      }
    }
  }

  private findBestPair(): [Branch, Branch] | null {
    const byChannel = new Map<number, { sends: Branch[]; recvs: Branch[] }>();
    for (const branch of this.live) {
      let entry = byChannel.get(branch.channel.id);
      if (entry === undefined) {
        entry = { sends: [], recvs: [] };
        byChannel.set(branch.channel.id, entry);
      }
      (branch.kind === 'send' ? entry.sends : entry.recvs).push(branch);
    }
    let best: { key: number[]; send: Branch; recv: Branch } | null = null;
    for (const entry of byChannel.values()) {
      for (const send of entry.sends) {
        for (const recv of entry.recvs) {
          // Two branches of the same select must never pair with each other.
          if (send.op === recv.op) continue;
          const earlier = send.op.id < recv.op.id ? send : recv;
          const later = send.op.id < recv.op.id ? recv : send;
          const key = [earlier.op.id, later.op.id, earlier.index, later.index];
          if (best === null || compareKeys(key, best.key) < 0) {
            best = { key, send, recv };
          }
        }
      }
    }
    return best === null ? null : [best.send, best.recv];
  }
}

class SelectHandle implements OperationHandle {
  private readonly kernel: Kernel;
  private readonly op: OpRecord;
  readonly promise: Promise<SelectOutcome>;

  constructor(kernel: Kernel, op: OpRecord, promise: Promise<SelectOutcome>) {
    this.kernel = kernel;
    this.op = op;
    this.promise = promise;
  }

  get id(): number {
    return this.op.id;
  }

  cancel(): boolean {
    return this.kernel.cancelRecord(this.op);
  }

  onSettled(listener: (outcome: SelectOutcome) => void): void {
    this.kernel.addListener(this.op, listener);
  }
}

/**
 * A zero-buffer channel. send()/recv() are one-branch selects; use
 * Kernel.select() for multi-branch waits.
 */
export class Channel<T> {
  readonly id: number;
  closed = false;
  private readonly kernel: Kernel;

  constructor(id: number, kernel: Kernel) {
    this.id = id;
    this.kernel = kernel;
  }

  /** Resolves only when a receiver pairs with this send. */
  send(payload: T, options: SelectOptions = {}): OperationHandle {
    return this.kernel.select([{ kind: 'send', channel: this, payload }], options);
  }

  /** Resolves only when a sender pairs with this receive. */
  recv(options: SelectOptions = {}): OperationHandle {
    return this.kernel.select([{ kind: 'recv', channel: this }], options);
  }

  /**
   * Fail every pending branch on this channel. Branches of the same
   * operations on other channels keep matching.
   */
  close(): void {
    this.kernel.closeChannel(this);
  }
}
