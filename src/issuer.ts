/**
 * Serial issuance engine.
 *
 * Invariants enforced here, on top of the pure transitions in `hlc.ts`:
 *  1. Tickets are processed one at a time, in registration (enqueue) order.
 *  2. A timestamp is returned only after its snapshot is durably written. If a
 *     write fails, the issuer is permanently poisoned and every later request
 *     is rejected.
 *  3. A remote event is screened for clock lead at enqueue time. An over-limit
 *     event is rejected without touching the clock and without taking a slot.
 *  4. Counter exhaustion parks the ticket until the wall clock is observed to
 *     exceed the saturated physical value. Nothing is wrapped or invented.
 *  5. A queued or waiting ticket may be cancelled; a ticket whose snapshot is
 *     already being written cannot be withdrawn — it completes normally.
 *  6. A local batch (`issueLocalBatch`) occupies a single queue slot. Its whole
 *     group of strictly increasing timestamps is computed in one activation and
 *     committed in one durable write. Cancellation or a write failure before
 *     that write leaves the durable state exactly as it was before the batch;
 *     nothing inside the group is ever partially visible.
 */

import {
  advance,
  assertTimestamp,
  compareTimestamps,
  interleave,
  isSaturated,
  LogicalOverflowError,
  logicalCapacityFor,
  validatePolicy,
  type ClockPolicy,
  type Issued,
  type Timestamp,
} from './hlc.ts';
import {
  ClockError,
  ClockWriteError,
  InvalidClockStateError,
  InvalidPolicyError,
  InvalidWallClockError,
  IssuanceCancelledError,
  IssuerStoppedError,
  RemoteLeadExceededError,
} from './errors.ts';
import {
  cloneState,
  emptyState,
  normalizePersistedState,
  STATE_VERSION,
  type IssuanceRecord,
  type OverflowWait,
  type PersistedState,
} from './state.ts';
import type { ClockStore } from './store.ts';

/** Live notification about a ticket parked on counter exhaustion. */
export interface OverflowWaitEvent {
  readonly atPhysical: number;
  readonly startedAtWall: number;
  readonly resolvedAtWall: number | null;
  readonly polls: number;
}

export type OverflowWaitOutcome = 'resolved' | 'cancelled' | 'stopped' | 'write-failed';

export interface IssuerHooks {
  /** Fired once a snapshot has been durably written. */
  readonly onCommit?: (record: IssuanceRecord, result: IssuanceResult) => void;
  /** Fired when a ticket parks waiting for the wall clock to advance. */
  readonly onOverflowWaitStart?: (info: OverflowWaitEvent) => void;
  /** Fired when such a wait is lifted or abandoned. */
  readonly onOverflowWaitEnd?: (info: OverflowWaitEvent, outcome: OverflowWaitOutcome) => void;
  /** Fired when a ticket is rejected without being persisted. */
  readonly onCancel?: (reason: 'caller' | 'close') => void;
}

export interface IssuerOptions {
  readonly store: ClockStore;
  readonly policy: ClockPolicy;
  /** Returns milliseconds since the Unix epoch. */
  readonly wallClock: () => number;
  /** Clock for record audit fields. Defaults to `wallClock`. */
  readonly auditClock?: () => number;
  /** Poll period while waiting for the wall clock. Default 2 ms. */
  readonly pollIntervalMs?: number;
  /** Injectable sleep, primarily for tests. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly hooks?: IssuerHooks;
}

export interface IssuanceOptions {
  /** Cancels the request while it is queued or waiting for the wall clock. */
  readonly signal?: AbortSignal;
}

export interface IssuanceResult {
  readonly seq: number;
  readonly kind: 'local' | 'receive';
  readonly timestamp: Timestamp;
  /** Fixed-width encoding as a decimal string: physical << bits | logical. */
  readonly interleaved: string;
  readonly remote: Timestamp | null;
  readonly wallAtEnqueue: number;
  readonly wallAtIssue: number;
  readonly overflowWait: OverflowWait | null;
  /** True if the caller cancelled after persistence had already begun. */
  readonly cancelledDuringPersistence: boolean;
  readonly record: IssuanceRecord;
}

type TicketPhase = 'queued' | 'active' | 'persisting' | 'settled';

interface MutableOverflowWait {
  atPhysical: number;
  startedAtWall: number;
  resolvedAtWall: number | null;
  polls: number;
}

/** One member of a batch while its group is being computed. */
interface BatchItem {
  readonly issued: Issued;
  readonly wallAtIssue: number;
  readonly wait: MutableOverflowWait | null;
}

interface BatchAbandonment {
  readonly error: Error;
  readonly waits: readonly MutableOverflowWait[];
}

interface Ticket {
  readonly kind: 'local' | 'receive';
  /** Number of local timestamps this ticket produces; always 1 for receives. */
  readonly count: number;
  /** True when the caller used a batch entry and expects an array result. */
  readonly batch: boolean;
  readonly remote: Timestamp | null;
  readonly wallAtEnqueue: number;
  readonly signal: AbortSignal | undefined;
  readonly controller: AbortController;
  readonly promise: Promise<IssuanceResult | IssuanceResult[]>;
  readonly resolve: (result: IssuanceResult | IssuanceResult[]) => void;
  readonly reject: (error: Error) => void;
  phase: TicketPhase;
  /** Set when a queued/active ticket must abandon work. */
  stopError: Error | null;
  /** Abort during persistence is recorded but not honoured. */
  cancelledDuringPersistence: boolean;
  detachAbort: () => void;
}

const DEFAULT_POLL_INTERVAL_MS = 2;

export class HlcIssuer {
  readonly #store: ClockStore;
  readonly #policy: ClockPolicy;
  readonly #wallClock: () => number;
  readonly #auditClock: () => number;
  readonly #pollIntervalMs: number;
  readonly #sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly #hooks: IssuerHooks;

  #state: PersistedState;
  #queue: Ticket[] = [];
  #active: Ticket | null = null;
  #pumping = false;
  #pumpPromise: Promise<void> | null = null;
  #stopError: Error | null = null;

  private constructor(
    state: PersistedState,
    store: ClockStore,
    policy: ClockPolicy,
    wallClock: () => number,
    auditClock: () => number,
    pollIntervalMs: number,
    sleep: (ms: number, signal?: AbortSignal) => Promise<void>,
    hooks: IssuerHooks,
  ) {
    this.#state = state;
    this.#store = store;
    this.#policy = policy;
    this.#wallClock = wallClock;
    this.#auditClock = auditClock;
    this.#pollIntervalMs = pollIntervalMs;
    this.#sleep = sleep;
    this.#hooks = hooks;
  }

  /**
   * Load the persisted state (if any), validate it, then return an issuer.
   * A missing snapshot starts an empty clock. Corrupt snapshots reject with
   * `InvalidClockStateError` rather than silently restarting from scratch.
   */
  static async open(options: IssuerOptions): Promise<HlcIssuer> {
    const policy = validatePolicy(options.policy);
    const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    if (
      typeof pollIntervalMs !== 'number' ||
      !Number.isFinite(pollIntervalMs) ||
      pollIntervalMs < 0
    ) {
      throw new InvalidPolicyError('pollIntervalMs must be a finite number >= 0');
    }
    const auditClock = options.auditClock ?? options.wallClock;
    const sleep = options.sleep ?? abortableSleep;

    const raw = await options.store.read();
    const state = raw === null || raw === undefined ? emptyState() : normalizePersistedState(raw, policy);

    return new HlcIssuer(
      state,
      options.store,
      policy,
      options.wallClock,
      auditClock,
      pollIntervalMs,
      sleep,
      options.hooks ?? {},
    );
  }

  get policy(): ClockPolicy {
    return this.#policy;
  }

  /** Last successfully committed timestamp, or null before the first one. */
  get lastTimestamp(): Timestamp | null {
    return this.#state.clock;
  }

  /** Next sequence number that will be recorded. */
  get nextSeq(): number {
    return this.#state.nextSeq;
  }

  /** Number of tickets enqueued but not yet settled (the active one included). */
  get pendingCount(): number {
    return this.#queue.length + (this.#active !== null ? 1 : 0);
  }

  /** Non-null once issuance has stopped (write failure or explicit close). */
  get stoppedError(): Error | null {
    return this.#stopError;
  }

  get isStopped(): boolean {
    return this.#stopError !== null;
  }

  /** Capacity of the logical counter under this issuer's policy. */
  get logicalCapacity(): number {
    return logicalCapacityFor(this.#policy.logicalBits);
  }

  /** True when the last committed timestamp has exhausted its counter. */
  get saturated(): boolean {
    const clock = this.#state.clock;
    return clock === null ? false : isSaturated(clock, this.#policy.logicalBits);
  }

  /** Deep copy of the durable state as currently held in memory. */
  snapshot(): PersistedState {
    return cloneState(this.#state);
  }

  /**
   * Issue a timestamp for a local event. Resolves only after the new snapshot
   * is durably written. Rejects if the request is cancelled before persistence
   * starts, or if the issuer has stopped.
   */
  issueLocal(options: IssuanceOptions = {}): Promise<IssuanceResult> {
    return this.#enqueue('local', null, options.signal, undefined, 1, false) as Promise<IssuanceResult>;
  }

  /**
   * Issue a batch of `count` strictly increasing timestamps for a group of
   * coordination messages. The whole batch occupies a single slot in the
   * serial issuance queue and is returned only after every member has been
   * durably written in one snapshot: the group is all-or-nothing.
   *
   * If the logical counter is exhausted partway through the group, the batch
   * parks exactly as a single ticket would and resumes when the wall clock
   * advances past the saturated physical value. Cancellation before
   * persistence, or a failed durable write, leaves no visible result from any
   * member; later issuance continues from the last confirmed snapshot.
   */
  issueLocalBatch(count: number, options: IssuanceOptions = {}): Promise<IssuanceResult[]> {
    if (!Number.isSafeInteger(count) || count < 1) {
      return Promise.reject(
        new InvalidPolicyError('issueLocalBatch count must be a safe integer >= 1'),
      );
    }
    return this.#enqueue(
      'local',
      null,
      options.signal,
      undefined,
      count,
      true,
    ) as Promise<IssuanceResult[]>;
  }

  /**
   * Issue a timestamp for a received remote event. The remote timestamp is
   * validated and screened against `maxRemoteLeadMs` at enqueue time; an
   * over-limit event rejects without changing the clock or taking a queue slot.
   * The result is strictly greater than the remote timestamp.
   */
  receive(remote: Timestamp, options: IssuanceOptions = {}): Promise<IssuanceResult> {
    let checked: Timestamp;
    try {
      checked = assertTimestamp(remote, this.#policy.logicalBits, 'remote timestamp');
    } catch (error) {
      return Promise.reject(error);
    }
    if (options.signal?.aborted) {
      return Promise.reject(new IssuanceCancelledError());
    }
    if (this.#stopError !== null) {
      return Promise.reject(
        new IssuerStoppedError('issuer is stopped and cannot accept receive events', {
          cause: this.#stopError,
        }),
      );
    }

    let wall: number;
    try {
      wall = this.#readWall();
    } catch (error) {
      return Promise.reject(error);
    }
    const lead = checked.physical - wall;
    if (lead > this.#policy.maxRemoteLeadMs) {
      return Promise.reject(
        new RemoteLeadExceededError(checked.physical, wall, this.#policy.maxRemoteLeadMs),
      );
    }
    return this.#enqueue('receive', checked, options.signal, wall, 1, false);
  }

  /**
   * Stop accepting work and reject queued/waiting tickets. A snapshot already
   * being written is allowed to finish. Resolves once the pump is idle.
   */
  async close(): Promise<void> {
    if (this.#stopError === null) {
      this.#stopError = new IssuerStoppedError('issuer was closed');
    }
    this.#rejectQueue(this.#stopError);
    const active = this.#active;
    if (active !== null && (active.phase === 'queued' || active.phase === 'active')) {
      active.stopError ??= this.#stopError;
      active.controller.abort();
    }
    if (this.#pumpPromise !== null) {
      await this.#pumpPromise.catch(() => undefined);
    }
  }

  #enqueue(
    kind: 'local' | 'receive',
    remote: Timestamp | null,
    signal: AbortSignal | undefined,
    preReadWall: number | undefined,
    count: number,
    batch: boolean,
  ): Promise<IssuanceResult | IssuanceResult[]> {
    if (this.#stopError !== null) {
      return Promise.reject(
        new IssuerStoppedError('issuer is stopped and cannot accept new events', {
          cause: this.#stopError,
        }),
      );
    }
    if (signal?.aborted) {
      return Promise.reject(new IssuanceCancelledError());
    }

    let wallAtEnqueue: number;
    try {
      wallAtEnqueue = preReadWall ?? this.#readWall();
    } catch (error) {
      return Promise.reject(error);
    }

    let resolve!: (result: IssuanceResult | IssuanceResult[]) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<IssuanceResult | IssuanceResult[]>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // Avoid unhandled-rejection noise for callers that attach a handler later.
    promise.catch(() => undefined);

    const controller = new AbortController();
    const ticket: Ticket = {
      kind,
      count,
      batch,
      remote,
      wallAtEnqueue,
      signal,
      controller,
      promise,
      resolve,
      reject,
      phase: 'queued',
      stopError: null,
      cancelledDuringPersistence: false,
      detachAbort: () => undefined,
    };

    if (signal !== undefined) {
      const onAbort = (): void => this.#requestCancel(ticket, 'caller');
      signal.addEventListener('abort', onAbort, { once: true });
      ticket.detachAbort = () => signal.removeEventListener('abort', onAbort);
    }

    this.#queue.push(ticket);
    this.#schedulePump();
    return promise;
  }

  #requestCancel(ticket: Ticket, origin: 'caller' | 'close'): void {
    if (ticket.phase === 'settled') return;
    if (ticket.phase === 'persisting') {
      if (origin === 'caller') ticket.cancelledDuringPersistence = true;
      return;
    }
    if (ticket.phase === 'queued') {
      const index = this.#queue.indexOf(ticket);
      if (index >= 0) this.#queue.splice(index, 1);
      ticket.phase = 'settled';
      ticket.detachAbort();
      ticket.reject(
        origin === 'caller'
          ? new IssuanceCancelledError('issuance was cancelled while queued')
          : this.#stopError ?? new IssuerStoppedError('issuer was closed'),
      );
      this.#hooks.onCancel?.(origin);
      return;
    }
    // Active: abandon the transition / overflow wait.
    ticket.stopError ??=
      origin === 'caller'
        ? new IssuanceCancelledError('issuance was cancelled while awaiting the wall clock')
        : this.#stopError ?? new IssuerStoppedError('issuer was closed');
    ticket.controller.abort();
  }

  #rejectQueue(error: Error): void {
    const queued = this.#queue;
    this.#queue = [];
    for (const ticket of queued) {
      if (ticket.phase !== 'queued') continue;
      ticket.phase = 'settled';
      ticket.detachAbort();
      ticket.reject(error);
      this.#hooks.onCancel?.('close');
    }
  }

  #schedulePump(): void {
    if (this.#pumping || this.#pumpPromise !== null) return;
    this.#pumping = true;
    this.#pumpPromise = this.#pump().finally(() => {
      this.#pumpPromise = null;
      this.#pumping = false;
      if (this.#stopError === null && this.#queue.length > 0) this.#schedulePump();
    });
  }

  async #pump(): Promise<void> {
    while (this.#stopError === null && this.#queue.length > 0) {
      const ticket = this.#queue.shift();
      if (ticket === undefined) break;
      if (ticket.phase !== 'queued') continue;
      this.#active = ticket;
      try {
        await this.#process(ticket);
      } finally {
        this.#active = null;
      }
    }
  }

  async #process(ticket: Ticket): Promise<void> {
    ticket.phase = 'active';
    try {
      if (ticket.batch) {
        const outcome = await this.#computeBatch(ticket);
        if (outcome.items === null || outcome.abandoned !== null) {
          this.#settleRejected(
            ticket,
            outcome.abandoned ?? new IssuanceCancelledError(),
            outcome.waits,
          );
          return;
        }
        await this.#commitBatch(ticket, outcome.items);
        return;
      }      const outcome = await this.#computeIssuance(ticket);
      if (outcome.issued === null || outcome.abandoned !== null) {
        this.#settleRejected(
          ticket,
          outcome.abandoned ?? new IssuanceCancelledError(),
          outcome.wait === null ? [] : [outcome.wait],
        );
        return;
      }
      await this.#commit(ticket, outcome.issued, outcome.wallAtIssue, outcome.wait);
    } catch (error) {
      this.#settleRejected(ticket, error, []);
    }
  }

  /**
   * Run the pure transition, polling the wall clock while the counter is
   * exhausted. Returns `{ issued: null, abandoned }` when the ticket was
   * cancelled or the issuer stopped before persistence began.
   */
  async #computeIssuance(
    ticket: Ticket,
  ): Promise<{
    issued: Issued | null;
    wallAtIssue: number;
    wait: MutableOverflowWait | null;
    abandoned: Error | null;
  }> {
    let wait: MutableOverflowWait | null = null;
    let wallAtIssue = -1;
    while (true) {
      if (ticket.stopError !== null) {
        return { issued: null, wallAtIssue, wait, abandoned: ticket.stopError };
      }
      if (ticket.signal?.aborted) {
        return {
          issued: null,
          wallAtIssue,
          wait,
          abandoned: new IssuanceCancelledError('issuance was cancelled while queued'),
        };
      }
      wallAtIssue = this.#readWall();
      try {
        const issued = advance(
          this.#baseState(),
          wallAtIssue,
          ticket.remote,
          this.#policy.logicalBits,
        );
        if (wait !== null) wait.resolvedAtWall = wallAtIssue;
        return { issued, wallAtIssue, wait, abandoned: null };
      } catch (error) {
        if (!(error instanceof LogicalOverflowError)) throw error;
        if (wait === null) {
          wait = {
            atPhysical: error.atPhysical,
            startedAtWall: wallAtIssue,
            resolvedAtWall: null,
            polls: 0,
          };
          this.#hooks.onOverflowWaitStart?.(snapshotWait(wait));
        }
        try {
          await this.#sleep(this.#pollIntervalMs, ticket.controller.signal);
        } catch (sleepError) {
          return {
            issued: null,
            wallAtIssue,
            wait,
            abandoned: ticket.stopError ?? new IssuanceCancelledError(),
          };
        }
        wait.polls += 1;
      }
    }
  }

  async #commit(
    ticket: Ticket,
    issued: Issued,
    wallAtIssue: number,
    wait: MutableOverflowWait | null,
  ): Promise<void> {
    const timestamp = issued.timestamp;
    if (this.#state.clock !== null && compareTimestamps(timestamp, this.#state.clock) <= 0) {
      this.#settleRejected(
        ticket,
        new InvalidClockStateError(
          `internal monotonicity violation: ${formatTs(timestamp)} <= ${formatTs(this.#state.clock)}`,
        ),
        wait === null ? [] : [wait],
      );
      return;
    }
    if (
      ticket.kind === 'receive' &&
      ticket.remote !== null &&
      compareTimestamps(timestamp, ticket.remote) <= 0
    ) {
      this.#settleRejected(
        ticket,
        new InvalidClockStateError(
          `internal causality violation: ${formatTs(timestamp)} <= remote ${formatTs(ticket.remote)}`,
        ),
        wait === null ? [] : [wait],
      );
      return;
    }

    const overflowWait: OverflowWait | null =
      wait === null || wait.resolvedAtWall === null
        ? null
        : {
            atPhysical: wait.atPhysical,
            startedAtWall: wait.startedAtWall,
            resolvedAtWall: wait.resolvedAtWall,
            polls: wait.polls,
          };
    if (wait !== null) {
      this.#hooks.onOverflowWaitEnd?.(snapshotWait(wait), 'resolved');
    }

    const record: IssuanceRecord = {
      seq: this.#state.nextSeq,
      kind: ticket.kind,
      timestamp: { physical: timestamp.physical, logical: timestamp.logical },
      interleaved: interleave(timestamp, this.#policy.logicalBits).toString(),
      wallAtEnqueue: ticket.wallAtEnqueue,
      wallAtIssue,
      remote: ticket.remote,
      overflowWait,
      committedAt: this.#readAuditClock(),
    };
    const next: PersistedState = {
      version: STATE_VERSION,
      clock: { physical: timestamp.physical, logical: timestamp.logical },
      nextSeq: this.#state.nextSeq + 1,
      records: [...this.#state.records, record],
    };

    // From here on the ticket cannot be withdrawn: its value will be durable.
    ticket.phase = 'persisting';
    try {
      await this.#store.write(next);
    } catch (error) {
      await this.#failWrite(ticket, [record], wait === null ? [] : [wait], error);
      return;
    }

    this.#state = next;
    ticket.phase = 'settled';
    ticket.detachAbort();

    const result: IssuanceResult = {
      seq: record.seq,
      kind: record.kind,
      timestamp,
      interleaved: record.interleaved,
      remote: ticket.remote,
      wallAtEnqueue: ticket.wallAtEnqueue,
      wallAtIssue,
      overflowWait,
      cancelledDuringPersistence: ticket.cancelledDuringPersistence,
      record,
    };
    this.#hooks.onCommit?.(record, result);
    ticket.resolve(result);
  }

  /**
   * Compute every timestamp of a local-batch ticket in one activation. The
   * working clock advances member by member without touching durable state;
   * counter exhaustion parks the whole group on the wall clock exactly like a
   * single ticket. Returns `{ items: null, abandoned }` when the batch is
   * cancelled or the issuer stops before persistence begins.
   */
  async #computeBatch(
    ticket: Ticket,
  ): Promise<{
    items: BatchItem[] | null;
    waits: MutableOverflowWait[];
    abandoned: Error | null;
  }> {
    const waits: MutableOverflowWait[] = [];
    const items: BatchItem[] = [];
    // Working clock: starts from the last confirmed snapshot, never persisted
    // unless the whole group commits.
    let working: Timestamp = this.#baseState();
    let wait: MutableOverflowWait | null = null;
    while (items.length < ticket.count) {
      if (ticket.stopError !== null) {
        return { items: null, waits, abandoned: ticket.stopError };
      }
      if (ticket.signal?.aborted) {
        return {
          items: null,
          waits,
          abandoned: new IssuanceCancelledError('batch issuance was cancelled while queued'),
        };
      }
      const wallAtIssue = this.#readWall();
      try {
        const issued = advance(working, wallAtIssue, null, this.#policy.logicalBits);
        // A wait that parked the group is lifted by this successful member.
        const liftingWait = wait;
        if (liftingWait !== null) {
          liftingWait.resolvedAtWall = wallAtIssue;
          wait = null;
        }
        items.push({ issued, wallAtIssue, wait: liftingWait });
        working = issued.timestamp;
      } catch (error) {
        if (!(error instanceof LogicalOverflowError)) throw error;
        if (wait === null) {
          wait = {
            atPhysical: error.atPhysical,
            startedAtWall: wallAtIssue,
            resolvedAtWall: null,
            polls: 0,
          };
          waits.push(wait);
          this.#hooks.onOverflowWaitStart?.(snapshotWait(wait));
        }
        try {
          await this.#sleep(this.#pollIntervalMs, ticket.controller.signal);
        } catch {
          return {
            items: null,
            waits,
            abandoned: ticket.stopError ?? new IssuanceCancelledError(),
          };
        }
        wait.polls += 1;
      }
    }
    return { items, waits, abandoned: null };
  }

  /**
   * Validate, record and durably write a whole batch as a single snapshot.
   * On any failure the durable state is left untouched (a write rejection
   * poisons the issuer as usual); no member becomes partially visible.
   */
  async #commitBatch(ticket: Ticket, items: BatchItem[]): Promise<void> {
    const timestamps = items.map((item) => item.issued.timestamp);

    if (this.#state.clock !== null && compareTimestamps(timestamps[0]!, this.#state.clock) <= 0) {
      this.#settleRejected(
        ticket,
        new InvalidClockStateError(
          `internal monotonicity violation: batch head ${formatTs(timestamps[0]!)} <= ` +
            formatTs(this.#state.clock),
        ),
        this.#batchWaits(items),
      );
      return;
    }
    for (let index = 1; index < timestamps.length; index += 1) {
      if (compareTimestamps(timestamps[index]!, timestamps[index - 1]!) <= 0) {
        this.#settleRejected(
          ticket,
          new InvalidClockStateError(
            `internal batch monotonicity violation at member ${index}: ` +
              `${formatTs(timestamps[index]!)} <= ${formatTs(timestamps[index - 1]!)}`,
          ),
          this.#batchWaits(items),
        );
        return;
      }
    }

    const records: IssuanceRecord[] = [];
    const results: IssuanceResult[] = [];
    let seq = this.#state.nextSeq;
    for (const item of items) {
      const timestamp = item.issued.timestamp;
      const memberWait = item.wait;
      const overflowWait: OverflowWait | null =
        memberWait === null || memberWait.resolvedAtWall === null
          ? null
          : {
              atPhysical: memberWait.atPhysical,
              startedAtWall: memberWait.startedAtWall,
              resolvedAtWall: memberWait.resolvedAtWall,
              polls: memberWait.polls,
            };
      const record: IssuanceRecord = {
        seq,
        kind: 'local',
        timestamp: { physical: timestamp.physical, logical: timestamp.logical },
        interleaved: interleave(timestamp, this.#policy.logicalBits).toString(),
        wallAtEnqueue: ticket.wallAtEnqueue,
        wallAtIssue: item.wallAtIssue,
        remote: null,
        overflowWait,
        committedAt: this.#readAuditClock(),
      };
      const result: IssuanceResult = {
        seq,
        kind: 'local',
        timestamp,
        interleaved: record.interleaved,
        remote: null,
        wallAtEnqueue: ticket.wallAtEnqueue,
        wallAtIssue: item.wallAtIssue,
        overflowWait,
        cancelledDuringPersistence: ticket.cancelledDuringPersistence,
        record,
      };
      records.push(record);
      results.push(result);
      seq += 1;
    }

    // Every wait that fed the group resolved before persistence began.
    for (const wait of this.#batchWaits(items)) {
      this.#hooks.onOverflowWaitEnd?.(snapshotWait(wait), 'resolved');
    }

    const head = timestamps[timestamps.length - 1]!;
    const next: PersistedState = {
      version: STATE_VERSION,
      clock: { physical: head.physical, logical: head.logical },
      nextSeq: this.#state.nextSeq + records.length,
      records: [...this.#state.records, ...records],
    };

    // From here on the batch cannot be withdrawn: its whole group will be durable.
    ticket.phase = 'persisting';
    try {
      await this.#store.write(next);
    } catch (error) {
      await this.#failWrite(ticket, records, this.#batchWaits(items), error);
      return;
    }

    this.#state = next;
    ticket.phase = 'settled';
    ticket.detachAbort();
    // An abort may have landed while the write was in flight; rebuild the
    // results with the final flag value.
    const settledResults: IssuanceResult[] = results.map((result) =>
      result.cancelledDuringPersistence === ticket.cancelledDuringPersistence
        ? result
        : { ...result, cancelledDuringPersistence: ticket.cancelledDuringPersistence },
    );
    for (let index = 0; index < records.length; index += 1) {
      this.#hooks.onCommit?.(records[index]!, settledResults[index]!);
    }
    ticket.resolve(settledResults);
  }

  #batchWaits(items: BatchItem[]): MutableOverflowWait[] {
    const waits: MutableOverflowWait[] = [];
    for (const item of items) {
      if (item.wait !== null && !waits.includes(item.wait)) waits.push(item.wait);
    }
    return waits;
  }

  async #failWrite(
    ticket: Ticket,
    records: readonly IssuanceRecord[],
    waits: readonly MutableOverflowWait[],
    error: unknown,
  ): Promise<void> {
    const first = records[0]!;
    const last = records[records.length - 1]!;
    const scope =
      records.length === 1
        ? `issuance ${first.seq} at ${formatTs(first.timestamp)}`
        : `batch of ${records.length} issuances (seq ${first.seq}..${last.seq})`;
    const wrapped =
      error instanceof ClockWriteError
        ? error
        : new ClockWriteError(`could not persist ${scope}`, { cause: error });
    this.#stopError = wrapped;
    for (const wait of waits) {
      this.#hooks.onOverflowWaitEnd?.(snapshotWait(wait), 'write-failed');
    }
    ticket.phase = 'settled';
    ticket.detachAbort();
    ticket.reject(wrapped);
    const stop = new IssuerStoppedError('issuer stopped after a durable write failure', {
      cause: wrapped,
    });
    this.#rejectQueue(stop);
  }

  #settleRejected(
    ticket: Ticket,
    error: unknown,
    waits: readonly MutableOverflowWait[],
  ): void {
    if (ticket.phase === 'settled') return;
    const resolved =
      error instanceof ClockError
        ? error
        : new InvalidClockStateError(
            `issuance failed: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          );
    for (const wait of waits) {
      const outcome: OverflowWaitOutcome =
        resolved instanceof IssuanceCancelledError
          ? 'cancelled'
          : resolved instanceof IssuerStoppedError
            ? 'stopped'
            : 'write-failed';
      this.#hooks.onOverflowWaitEnd?.(snapshotWait(wait), outcome);
    }
    ticket.phase = 'settled';
    ticket.detachAbort();
    ticket.reject(resolved);
    if (resolved instanceof IssuanceCancelledError) this.#hooks.onCancel?.('caller');
  }

  /** Base for pure transitions: the last committed value, or a neutral start. */
  #baseState(): Timestamp {
    return this.#state.clock ?? { physical: 0, logical: -1 };
  }

  #readWall(): number {
    return readWallClock(this.#wallClock, 'the wall clock');
  }

  #readAuditClock(): number {
    return readWallClock(this.#auditClock, 'the audit clock');
  }
}

function readWallClock(port: () => number, label: string): number {
  let value: unknown;
  try {
    value = port();
  } catch (error) {
    throw new InvalidWallClockError(`${label} port threw`, { cause: error });
  }
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    throw new InvalidWallClockError(
      `${label} returned ${String(value)}; expected a non-negative safe integer in ms`,
    );
  }
  return value;
}

function snapshotWait(wait: MutableOverflowWait): OverflowWaitEvent {
  return {
    atPhysical: wait.atPhysical,
    startedAtWall: wait.startedAtWall,
    resolvedAtWall: wait.resolvedAtWall,
    polls: wait.polls,
  };
}

function formatTs(timestamp: Timestamp): string {
  return `(${timestamp.physical},${timestamp.logical})`;
}

/**
 * Default sleep: timer plus abort support. A cancelled wait rejects promptly
 * even when the poll interval is long.
 */
function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new IssuanceCancelledError());
  return new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = (): void => {
      cleanup();
      reject(new IssuanceCancelledError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
