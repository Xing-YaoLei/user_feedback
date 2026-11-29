/**
 * Asynchronous RPC routing client.
 *
 * A call is resolved against a shared {@link Router}. Owners may answer with a
 * redirect hint instead of executing the request; the transport contract
 * guarantees that such an attempt was *not* executed, so it is safe to follow.
 *
 * - Permanent hints are merged into the shared table, per point, by
 *   generation, and every other call sees the result immediately.
 * - Temporary hints are used only by the call that received them and never
 *   enter the shared table.
 * - Redirect chains share one deadline and one attempt budget.
 * - Within one call the same `address + owner generation` pair is never
 *   attempted twice, so forwarding cycles terminate and are reported together
 *   with the addresses already contacted.
 * - A call that already succeeded returns its value; later routing changes
 *   cannot retroactively invalidate it.
 */

import {
  Router,
  isShardKey,
  validatePermanentHint,
  validateTemporaryHint,
  type OwnerHint,
  type PermanentHint,
  type RouteSegment,
  type TemporaryHint,
} from './router.ts';

/** Where the address used by an attempt came from. */
export type AttemptSource = 'route' | 'permanent-hint' | 'temporary-hint';

export type AttemptOutcome = 'ok' | 'redirect' | 'error';

/** One transport attempt made while resolving a call. */
export interface AttemptRecord {
  readonly address: string;
  /**
   * Owner generation associated with the attempted address, or `null` when the
   * address came from a temporary hint, which carries no generation.
   */
  readonly generation: number | null;
  readonly source: AttemptSource;
  readonly outcome: AttemptOutcome;
  /** Present when the attempt failed or was rejected. */
  readonly error?: string;
}

/** Request handed to the transport adapter. */
export interface TransportRequest<TPayload = unknown> {
  /** Owner address to send the request to. */
  readonly address: string;
  /** Unsigned 32-bit shard key. */
  readonly key: number;
  readonly payload: TPayload;
  /** 1-based index of this attempt within the call. */
  readonly attempt: number;
  /** Owner generation, or `null` when the address came from a temporary hint. */
  readonly generation: number | null;
}

/** The owner executed the request; this is a terminal, successful result. */
export interface ExecutedResponse<TValue = unknown> {
  readonly kind: 'ok';
  readonly value: TValue;
}

/**
 * The owner declined to execute the request and points elsewhere.
 * The transport contract guarantees the request was not executed.
 */
export interface RedirectResponse {
  readonly kind: 'redirect';
  readonly hint: OwnerHint;
}

export type TransportResponse<TValue = unknown> =
  | ExecutedResponse<TValue>
  | RedirectResponse;

/**
 * Caller-supplied transport. Implementations must only resolve to a redirect
 * when the request is guaranteed not to have been executed.
 */
export interface TransportAdapter {
  send(
    request: TransportRequest,
    signal: AbortSignal,
  ): Promise<TransportResponse>;
}

export type HintStatus =
  | 'applied'
  | 'stale'
  | 'conflict'
  | 'invalid'
  | 'followed';

/** Outcome of a hint observed during a call. */
export interface HintRecord {
  readonly kind: OwnerHint['kind'];
  readonly address: string;
  readonly generation?: number;
  readonly start?: number;
  readonly end?: number;
  readonly status: HintStatus;
  readonly message: string;
}

export type CallFailureReason =
  | 'cycle'
  | 'attempt-budget'
  | 'deadline'
  | 'transport-error'
  | 'malformed-response'
  | 'invalid-hint'
  | 'route-conflict';

export interface CallSuccess<TValue = unknown> {
  readonly ok: true;
  readonly value: TValue;
  /** Address that executed the request. */
  readonly address: string;
  /** Owner generation of that address, or `null` for a temporary hop. */
  readonly generation: number | null;
  readonly attempts: readonly AttemptRecord[];
  readonly hints: readonly HintRecord[];
}

export interface CallFailure {
  readonly ok: false;
  readonly reason: CallFailureReason;
  readonly message: string;
  /** Every address actually contacted, in order. */
  readonly attempts: readonly AttemptRecord[];
  /** Same addresses as {@link attempts}, as plain strings. */
  readonly attemptedAddresses: readonly string[];
  readonly hints: readonly HintRecord[];
  /** Last transport error, when the failure came from the transport. */
  readonly error?: unknown;
}

export type CallResult<TValue = unknown> = CallSuccess<TValue> | CallFailure;

/* -------------------------------------------------------------------------
 * Batch calls
 * ---------------------------------------------------------------------- */

/** One operation of a batch, identified by its position in the input. */
export interface BatchItem<TPayload = unknown> {
  /** Unsigned 32-bit shard key. */
  readonly key: number;
  readonly payload: TPayload;
}

/** One entry of a delivery to a single owner. */
export interface BatchRequestEntry<TPayload = unknown> {
  /** Input position of the batch item this entry belongs to. */
  readonly id: number;
  readonly key: number;
  readonly payload: TPayload;
  /** 1-based attempt number for the item. */
  readonly attempt: number;
}

/**
 * A single delivery: every entry belongs to the same owner at the same
 * generation, because the batch is grouped by the route current at dispatch
 * time.
 */
export interface BatchTransportRequest<TPayload = unknown> {
  readonly address: string;
  readonly generation: number | null;
  readonly entries: readonly BatchRequestEntry<TPayload>[];
}

/** Reply for one entry of a delivery. */
export interface BatchReplyEntry<TValue = unknown> {
  /** Input position this reply answers. */
  readonly id: number;
  /**
   * The owner's answer. An entry whose `response` is absent counts as a lost
   * reply: the caller cannot know whether the operation was executed.
   */
  readonly response?: TransportResponse<TValue>;
}

/**
 * Reply for one delivery. Entries may be omitted: an omitted entry means the
 * reply for that operation was lost, so its result is unknown.
 */
export interface BatchTransportReply<TValue = unknown> {
  readonly entries: readonly BatchReplyEntry<TValue>[];
}

/** Caller-supplied transport for merged deliveries. */
export interface BatchTransportAdapter {
  /**
   * Deliver every entry to one owner in a single exchange. Implementations must
   * only return a `redirect` for an entry when that operation was guaranteed
   * not to have been executed.
   */
  sendBatch(
    request: BatchTransportRequest,
    signal: AbortSignal,
  ): Promise<BatchTransportReply>;
}

export type BatchItemStatus = 'ok' | 'failed' | 'unknown' | 'blocked';

/** Why a batch item's result could not be determined. */
export type BatchUnknownReason =
  | 'reply-lost'
  | 'deadline'
  | 'transport-error'
  | 'malformed-response';

interface BatchItemResultBase {
  /** Position in the original input array. */
  readonly index: number;
  readonly key: number;
  readonly status: BatchItemStatus;
  readonly ok: boolean;
  readonly message: string;
  /** Attempts made for this item only. */
  readonly attempts: readonly AttemptRecord[];
  /** Hints observed for this item only. */
  readonly hints: readonly HintRecord[];
}

/** The owner executed the operation; this is a terminal, successful result. */
export interface BatchItemSuccess<TValue = unknown> extends BatchItemResultBase {
  readonly status: 'ok';
  readonly ok: true;
  readonly value: TValue;
  /** Address that executed the operation. */
  readonly address: string;
  readonly generation: number | null;
}

/** Definite terminal failure; the transport contract guarantees non-execution. */
export interface BatchItemFailure extends BatchItemResultBase {
  readonly status: 'failed';
  readonly ok: false;
  readonly reason: CallFailureReason;
}

/**
 * The reply was lost (or unusable), so whether the owner executed the
 * operation is unknown. Later operations on the same key are blocked.
 */
export interface BatchItemUnknown extends BatchItemResultBase {
  readonly status: 'unknown';
  readonly ok: false;
  readonly reason: BatchUnknownReason;
  readonly error?: unknown;
}

/** Never sent: an earlier operation on the same key ended with an unknown result. */
export interface BatchItemBlocked extends BatchItemResultBase {
  readonly status: 'blocked';
  readonly ok: false;
  readonly reason: 'blocked-by-predecessor';
  /** Input position of the operation whose unknown result blocked this one. */
  readonly blockedBy: number;
}

export type BatchItemResult<TValue = unknown> =
  | BatchItemSuccess<TValue>
  | BatchItemFailure
  | BatchItemUnknown
  | BatchItemBlocked;

/** How a grouped delivery ended at the transport boundary. */
export type BatchDispatchOutcome =
  | 'delivered'
  | 'malformed-reply'
  | 'transport-error'
  | 'deadline';

/** One grouped delivery performed during a batch. */
export interface BatchDispatchRecord {
  /** 1-based dispatch round. Every item is attempted at most once per round. */
  readonly round: number;
  readonly address: string;
  readonly generation: number | null;
  /** Entries sent together, in input order. */
  readonly entries: readonly {
    readonly id: number;
    readonly key: number;
    readonly attempt: number;
  }[];
  readonly outcome: BatchDispatchOutcome;
}

export interface BatchResult<TValue = unknown> {
  /** One result per input item, in the original input order. */
  readonly results: readonly BatchItemResult<TValue>[];
  /** Every grouped delivery in dispatch order, for auditing where items went. */
  readonly dispatches: readonly BatchDispatchRecord[];
}

export interface RoutingClientOptions {
  readonly router: Router;
  /**
   * Transport used by both entry points. It must implement `send()` for
   * {@link RoutingClient.call}; a batch-only object implementing `sendBatch()`
   * is also accepted and enables only {@link RoutingClient.callBatch}.
   */
  readonly transport?: TransportAdapter | BatchTransportAdapter;
  /**
   * Batch transport used by {@link RoutingClient.callBatch}. Defaults to
   * `transport` when that object also implements `sendBatch`.
   */
  readonly batchTransport?: BatchTransportAdapter;
  /** Total attempts allowed across the whole redirect chain. Default 8. */
  readonly maxAttempts?: number;
  /** Total wall-clock budget in milliseconds across the chain. Default 5000. */
  readonly deadlineMs?: number;
  /** Clock, injectable for tests. Defaults to `Date.now`. */
  readonly now?: () => number;
}

export interface CallOptions {
  readonly maxAttempts?: number;
  readonly deadlineMs?: number;
}

/** Per-item budget for a batch call; each item keeps its own attempt chain. */
export interface BatchOptions {
  readonly maxAttempts?: number;
  readonly deadlineMs?: number;
}

interface NextAttempt {
  readonly address: string;
  readonly generation: number | null;
  readonly source: AttemptSource;
}

/** Mutable bookkeeping for one batch item as it advances through rounds. */
interface BatchItemState<TPayload = unknown> {
  readonly index: number;
  readonly key: number;
  readonly payload: TPayload;
  readonly attempts: AttemptRecord[];
  readonly hints: HintRecord[];
  /** `address + generation` pairs already attempted by this item. */
  readonly seen: Set<string>;
  /** Fixed destination for the next attempt; `null` means resolve from table. */
  pending: NextAttempt | null;
  attemptCount: number;
  started: boolean;
  deadlineAt: number;
  done: boolean;
  result?: BatchItemResult;
  /** Input-order predecessor on the same key, if any. */
  previous?: BatchItemState<TPayload>;
}

/** One item prepared for a delivery, plus the attempt it represents. */
interface DeliveryEntry<TPayload = unknown> {
  readonly state: BatchItemState<TPayload>;
  readonly target: NextAttempt;
  readonly entry: BatchRequestEntry<TPayload>;
}

/**
 * Index a batch reply by operation id. Returns `null` when the reply as a whole
 * is unusable. Duplicate ids keep their first entry, and entries for unknown
 * ids are ignored by the caller.
 */
function parseBatchReply(reply: unknown): Map<number, unknown> | null {
  if (reply === null || typeof reply !== 'object') return null;
  const entries = (reply as { entries?: unknown }).entries;
  if (!Array.isArray(entries)) return null;

  const byId = new Map<number, unknown>();
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object') continue;
    const id = (entry as { id?: unknown }).id;
    if (typeof id !== 'number' || !Number.isSafeInteger(id)) continue;
    if (byId.has(id)) continue;
    byId.set(id, entry);
  }
  return byId;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isTimeout(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    value > 0 &&
    (Number.isFinite(value) || value === Number.POSITIVE_INFINITY)
  );
}

/**
 * De-duplication key for "address + owner generation".
 * A `null` generation is only produced by temporary hints.
 */
function comboKey(address: string, generation: number | null): string {
  return `${address}\u0000${generation === null ? '?' : generation}`;
}

function describeAttempt(next: NextAttempt): string {
  return next.generation === null
    ? next.address
    : `${next.address}@${next.generation}`;
}

export class RoutingClient {
  readonly #router: Router;
  readonly #transport: TransportAdapter | undefined;
  readonly #batchTransport: BatchTransportAdapter | undefined;
  readonly #maxAttempts: number;
  readonly #deadlineMs: number;
  readonly #now: () => number;

  constructor(options: RoutingClientOptions) {
    if (options === null || typeof options !== 'object') {
      throw new TypeError('RoutingClient options are required');
    }
    if (!(options.router instanceof Router)) {
      throw new TypeError('options.router must be a Router instance');
    }

    // A batch transport may be supplied separately; otherwise the transport
    // is reused when it implements sendBatch().
    const batchTransport =
      options.batchTransport ??
      (typeof (options.transport as Partial<BatchTransportAdapter> | undefined)
        ?.sendBatch === 'function'
        ? (options.transport as unknown as BatchTransportAdapter)
        : undefined);
    if (
      batchTransport !== undefined &&
      (typeof batchTransport !== 'object' ||
        typeof batchTransport.sendBatch !== 'function')
    ) {
      throw new TypeError('options.batchTransport must implement sendBatch()');
    }

    // A single-call transport must implement send(). An object passed as
    // `transport` that only implements sendBatch() is accepted as a batch-only
    // client, but then call() has nothing to send with.
    const transport =
      typeof (options.transport as Partial<TransportAdapter> | undefined)
        ?.send === 'function'
        ? (options.transport as TransportAdapter)
        : undefined;
    if (transport === undefined && batchTransport === undefined) {
      throw new TypeError('options.transport must implement send()');
    }

    const maxAttempts = options.maxAttempts ?? 8;
    if (!isPositiveInteger(maxAttempts)) {
      throw new TypeError('maxAttempts must be a positive integer');
    }

    const deadlineMs = options.deadlineMs ?? 5000;
    if (!isTimeout(deadlineMs)) {
      throw new TypeError('deadlineMs must be a positive number');
    }

    this.#router = options.router;
    this.#transport = transport;
    this.#batchTransport = batchTransport;
    this.#maxAttempts = maxAttempts;
    this.#deadlineMs = deadlineMs;
    this.#now = options.now ?? Date.now;
  }

  /** Shared routing table observed and updated by this client. */
  get router(): Router {
    return this.#router;
  }

  /**
   * Resolve and execute one call.
   *
   * @param key unsigned 32-bit shard key
   * @throws RangeError when `key` is outside [0, 2^32)
   */
  async call<TValue = unknown, TPayload = unknown>(
    key: number,
    payload: TPayload,
    options: CallOptions = {},
  ): Promise<CallResult<TValue>> {
    const transport = this.#transport;
    if (transport === undefined) {
      throw new TypeError(
        'call() requires an options.transport that implements send()',
      );
    }

    // Validates the key and captures the initial owner.
    let pending: NextAttempt | null = this.#routeFor(key);

    const effectiveOptions: CallOptions =
      options === null || typeof options !== 'object' ? {} : options;

    const maxAttempts = effectiveOptions.maxAttempts ?? this.#maxAttempts;
    if (!isPositiveInteger(maxAttempts)) {
      throw new TypeError('maxAttempts must be a positive integer');
    }

    const deadlineMs = effectiveOptions.deadlineMs ?? this.#deadlineMs;
    if (!isTimeout(deadlineMs)) {
      throw new TypeError('deadlineMs must be a positive number');
    }

    const deadlineAt =
      deadlineMs === Number.POSITIVE_INFINITY
        ? Number.POSITIVE_INFINITY
        : this.#now() + deadlineMs;

    const attempts: AttemptRecord[] = [];
    const hints: HintRecord[] = [];
    // De-duplication is per call, keyed by address + owner generation, so a
    // cycle always terminates. Temporary hops carry no generation; they are
    // keyed by address with an empty generation, which still catches loops.
    const seen = new Set<string>();

    // Explains why a redirect could not move this key forward, so cycle reports
    // are actionable instead of merely repetitive.
    let blockedReason: string | undefined;

    const record = (
      target: NextAttempt,
      outcome: AttemptOutcome,
      error?: string,
    ): void => {
      attempts.push({
        address: target.address,
        generation: target.generation,
        source: target.source,
        outcome,
        ...(error === undefined ? {} : { error }),
      });
    };

    const fail = (
      reason: CallFailureReason,
      message: string,
      error?: unknown,
    ): CallFailure => {
      const copy = [...attempts];
      const base = {
        ok: false as const,
        reason,
        message,
        attempts: copy,
        attemptedAddresses: copy.map((attempt) => attempt.address),
        hints: [...hints],
      };
      return error === undefined ? base : { ...base, error };
    };

    for (;;) {
      // A temporary hint pins exactly one hop. Otherwise the key is resolved
      // again on every round, so this call also picks up permanent hints that
      // concurrent calls learned while it was in flight.
      const target: NextAttempt = pending ?? this.#routeFor(key);
      pending = null;

      const combo = comboKey(target.address, target.generation);
      if (seen.has(combo)) {
        return fail(
          'cycle',
          `forwarding cycle: ${describeAttempt(target)} was already attempted` +
            (blockedReason === undefined ? '' : ` (${blockedReason})`),
        );
      }
      if (attempts.length >= maxAttempts) {
        return fail(
          'attempt-budget',
          `attempt budget of ${maxAttempts} exhausted; ` +
            `next would have been ${describeAttempt(target)}`,
        );
      }
      if (this.#now() >= deadlineAt) {
        return fail(
          'deadline',
          `deadline of ${deadlineMs}ms exhausted after ${attempts.length} attempts; ` +
            `next would have been ${describeAttempt(target)}`,
        );
      }

      seen.add(combo);

      const controller = new AbortController();
      const timer = this.#armDeadline(controller, deadlineAt);

      let raw: unknown;
      try {
        raw = await transport.send(
          {
            address: target.address,
            key,
            payload,
            attempt: attempts.length + 1,
            generation: target.generation,
          },
          controller.signal,
        );
      } catch (error) {
        // Attribute the failure to the deadline only when our timer fired or
        // the injected clock says the budget is gone; otherwise it is a plain
        // transport error from the adapter.
        const timedOut =
          controller.signal.aborted ||
          (deadlineAt !== Number.POSITIVE_INFINITY && this.#now() >= deadlineAt);
        record(
          target,
          'error',
          error instanceof Error ? error.message : String(error),
        );
        return timedOut
          ? fail(
              'deadline',
              `deadline of ${deadlineMs}ms exhausted while waiting for ` +
                describeAttempt(target),
              error,
            )
          : fail(
              'transport-error',
              `transport failed for ${describeAttempt(target)}`,
              error,
            );
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }

      // A response that arrives is honoured even at the deadline boundary: an
      // executed result must never be discarded, and a redirect still carries
      // useful routing information. The deadline is re-checked before the next
      // attempt instead.
      const response = raw as Partial<TransportResponse> | null;

      if (response === null || typeof response !== 'object') {
        record(target, 'error', 'transport returned a non-object response');
        return fail(
          'malformed-response',
          `transport returned a non-object response (from ${describeAttempt(target)})`,
        );
      }

      if (response.kind === 'ok') {
        // Terminal: the value is kept even if routing changes afterwards.
        record(target, 'ok');
        return {
          ok: true,
          value: response.value as TValue,
          address: target.address,
          generation: target.generation,
          attempts: [...attempts],
          hints: [...hints],
        };
      }

      if (response.kind !== 'redirect') {
        const kind = String((response as { kind?: unknown }).kind);
        record(target, 'error', `unknown response kind ${kind}`);
        return fail(
          'malformed-response',
          `unknown response kind ${kind} (from ${describeAttempt(target)})`,
        );
      }

      const hint = (response as RedirectResponse).hint;
      if (hint === null || typeof hint !== 'object') {
        record(target, 'error', 'redirect carried no hint');
        return fail(
          'malformed-response',
          `redirect carried no hint (from ${describeAttempt(target)})`,
        );
      }

      if (hint.kind === 'temporary') {
        const invalidReason = validateTemporaryHint(hint as TemporaryHint);
        if (invalidReason !== null) {
          hints.push({
            kind: 'temporary',
            address:
              typeof (hint as TemporaryHint).address === 'string'
                ? (hint as TemporaryHint).address
                : '',
            status: 'invalid',
            message: invalidReason,
          });
          record(target, 'error', invalidReason);
          return fail(
            'invalid-hint',
            `invalid temporary hint from ${describeAttempt(target)}: ${invalidReason}`,
          );
        }

        const temporary: TemporaryHint = hint as TemporaryHint;
        hints.push({
          kind: 'temporary',
          address: temporary.address,
          status: 'followed',
          message: `forwarding this call only to ${temporary.address}`,
        });
        record(target, 'redirect');

        // Never written to the shared table. A temporary hint names an address
        // but not an owner generation, so the hop is de-duplicated by address
        // alone (generation `null`) rather than guessing one from the table.
        pending = {
          address: temporary.address,
          generation: null,
          source: 'temporary-hint',
        };
        continue;
      }

      if (hint.kind === 'permanent') {
        const invalidReason = validatePermanentHint(hint as PermanentHint);
        if (invalidReason !== null) {
          hints.push({
            kind: 'permanent',
            address:
              typeof (hint as PermanentHint).address === 'string'
                ? (hint as PermanentHint).address
                : '',
            status: 'invalid',
            message: invalidReason,
          });
          record(target, 'error', invalidReason);
          return fail(
            'invalid-hint',
            `invalid permanent hint from ${describeAttempt(target)}: ${invalidReason}`,
          );
        }

        const permanent: PermanentHint = hint as PermanentHint;
        const applied = this.#router.applyPermanentHint(permanent);
        hints.push({
          kind: 'permanent',
          address: permanent.address,
          generation: permanent.generation,
          start: permanent.start,
          end: permanent.end,
          status: applied.status,
          message: applied.message,
        });

        if (applied.status === 'conflict' || applied.status === 'invalid') {
          record(target, 'error', applied.message);
          return fail(
            applied.status === 'conflict' ? 'route-conflict' : 'invalid-hint',
            applied.message,
          );
        }

        record(target, 'redirect');

        // Judge this key by its own range and generation, never by a global
        // generation counter: a hint for one range must not be ignored just
        // because a disjoint range already learned a higher generation. The
        // table is the source of truth, so re-resolving also follows a newer
        // local owner when the hint was stale, and leaves the key where it was
        // when the hint does not cover it.
        if (applied.status === 'stale') {
          blockedReason =
            `hint ${permanent.address}@${permanent.generation} was not newer ` +
            `than the route covering key ${key}`;
        } else if (key < permanent.start || key >= permanent.end) {
          blockedReason =
            `hint range [${permanent.start}, ${permanent.end}) does not cover ` +
            `key ${key}, so the table is unchanged for this key`;
        } else {
          blockedReason = `the table already routed key ${key} to ${describeAttempt(target)}`;
        }

        // Re-resolve the key from the table, which is now the source of truth.
        // If the route changed, the next attempt is directly attributable to
        // the hint that was just adopted; if it did not change, the same
        // owner/generation pair repeats and the loop terminates as a cycle.
        const route: RouteSegment = this.#router.lookup(key);
        const routeCombo = comboKey(route.address, route.generation);
        if (routeCombo !== combo) {
          blockedReason = undefined;
          pending = {
            address: route.address,
            generation: route.generation,
            source: 'permanent-hint',
          };
        } else {
          pending = null;
        }
        continue;      }

      record(target, 'error', `unknown hint kind ${String((hint as OwnerHint).kind)}`);
      return fail(
        'malformed-response',
        `unknown hint kind ${String((hint as OwnerHint).kind)} ` +
          `(from ${describeAttempt(target)})`,
      );
    }
  }

  /**
   * Resolve and execute many operations in one batch.
   *
   * Delivery is grouped by the route current at each dispatch round, so items
   * that share an owner travel together. Results are returned in the original
   * input order.
   *
   * Ordering rules:
   * - Items with the same key are serialised in input order: a follower is
   *   only sent once its predecessor has reached a definite terminal state
   *   (`ok` or `failed`). Other keys are independent and keep advancing.
   * - A permanent hint updates the shared table under the usual generation
   *   rules and therefore influences entries not yet sent.
   * - A temporary hint moves only the item that received it.
   * - Only an explicit `redirect` proves the operation was not executed, so
   *   only those items are re-sent, and only within the item's own attempt
   *   budget and deadline.
   * - A missing reply leaves the result unknown; every later item on the same
   *   key is reported as blocked instead of being sent.
   *
   * @throws RangeError when any key is outside [0, 2^32)
   */
  async callBatch<TValue = unknown, TPayload = unknown>(
    items: readonly BatchItem<TPayload>[],
    options: BatchOptions = {},
  ): Promise<BatchResult<TValue>> {
    if (!Array.isArray(items)) {
      throw new TypeError('items must be an array of { key, payload }');
    }

    const batchTransport = this.#batchTransport;
    if (batchTransport === undefined) {
      throw new TypeError(
        'callBatch requires a batchTransport that implements sendBatch()',
      );
    }

    const effectiveOptions: BatchOptions =
      options === null || typeof options !== 'object' ? {} : options;

    const maxAttempts = effectiveOptions.maxAttempts ?? this.#maxAttempts;
    if (!isPositiveInteger(maxAttempts)) {
      throw new TypeError('maxAttempts must be a positive integer');
    }

    const deadlineMs = effectiveOptions.deadlineMs ?? this.#deadlineMs;
    if (!isTimeout(deadlineMs)) {
      throw new TypeError('deadlineMs must be a positive number');
    }

    // Validate every key before a single request leaves the client, so a bad
    // input never half-executes a batch.
    const states: BatchItemState<TPayload>[] = [];
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index] as BatchItem<TPayload> | undefined;
      if (item === null || typeof item !== 'object') {
        throw new TypeError(`batch item at index ${index} must be an object`);
      }
      if (!isShardKey(item.key)) {
        throw new RangeError(
          `batch item at index ${index} does not have an unsigned 32-bit key`,
        );
      }
      states.push({
        index,
        key: item.key,
        payload: item.payload,
        attempts: [],
        hints: [],
        seen: new Set<string>(),
        pending: null,
        attemptCount: 0,
        started: false,
        deadlineAt: Number.POSITIVE_INFINITY,
        done: false,
      });
    }

    // Input-order predecessor per key; a follower waits for it to finish.
    const previousByKey = new Map<number, BatchItemState<TPayload>>();
    for (const state of states) {
      const previous = previousByKey.get(state.key);
      if (previous !== undefined) state.previous = previous;
      previousByKey.set(state.key, state);
    }

    const dispatches: BatchDispatchRecord[] = [];

    const recordAttempt = (
      state: BatchItemState<TPayload>,
      target: NextAttempt,
      outcome: AttemptOutcome,
      error?: string,
    ): void => {
      state.attempts.push({
        address: target.address,
        generation: target.generation,
        source: target.source,
        outcome,
        ...(error === undefined ? {} : { error }),
      });
    };

    const finishOk = (
      state: BatchItemState<TPayload>,
      value: unknown,
      target: NextAttempt,
    ): void => {
      state.done = true;
      state.result = {
        index: state.index,
        key: state.key,
        status: 'ok',
        ok: true,
        message: `executed by ${describeAttempt(target)}`,
        attempts: [...state.attempts],
        hints: [...state.hints],
        value,
        address: target.address,
        generation: target.generation,
      };
    };

    const finishFailed = (
      state: BatchItemState<TPayload>,
      reason: CallFailureReason,
      message: string,
    ): void => {
      state.done = true;
      state.result = {
        index: state.index,
        key: state.key,
        status: 'failed',
        ok: false,
        reason,
        message,
        attempts: [...state.attempts],
        hints: [...state.hints],
      };
    };

    const finishUnknown = (
      state: BatchItemState<TPayload>,
      reason: BatchUnknownReason,
      message: string,
      error?: unknown,
    ): void => {
      state.done = true;
      state.result = {
        index: state.index,
        key: state.key,
        status: 'unknown',
        ok: false,
        reason,
        message,
        attempts: [...state.attempts],
        hints: [...state.hints],
        ...(error === undefined ? {} : { error }),
      };
    };

    const finishBlocked = (
      state: BatchItemState<TPayload>,
      blockedBy: number,
    ): void => {
      state.done = true;
      state.result = {
        index: state.index,
        key: state.key,
        status: 'blocked',
        ok: false,
        reason: 'blocked-by-predecessor',
        message:
          `not sent: operation #${blockedBy} on key ${state.key} left its ` +
          'result unknown',
        attempts: [...state.attempts],
        hints: [...state.hints],
        blockedBy,
      };
    };

    // True once the input-order predecessor reached a definite terminal state.
    // `unknown` and `blocked` are not definite, so followers stay parked.
    const isPredecessorSettled = (state: BatchItemState<TPayload>): boolean => {
      const previous = state.previous;
      if (previous === undefined) return true;
      if (!previous.done || previous.result === undefined) return false;
      return previous.result.status === 'ok' || previous.result.status === 'failed';
    };

    let round = 0;

    for (;;) {
      // Block every follower whose predecessor ended without a usable answer,
      // propagating the original culprit's index down the chain.
      for (const state of states) {
        if (state.done) continue;
        const previous = state.previous;
        if (previous === undefined || !previous.done) continue;
        const result = previous.result;
        if (result === undefined) continue;
        if (result.status === 'unknown') {
          finishBlocked(state, previous.index);
        } else if (result.status === 'blocked') {
          finishBlocked(state, result.blockedBy);
        }
      }

      const ready = states.some(
        (state) => !state.done && isPredecessorSettled(state),
      );
      if (!ready) break;

      round += 1;
      const planned = new Set<BatchItemState<TPayload>>();

      /** Apply the per-item budget/cycle/deadline checks and stage an entry. */
      const planAttempt = (
        state: BatchItemState<TPayload>,
        target: NextAttempt,
      ): BatchRequestEntry<TPayload> | undefined => {
        // consume any pinned destination for this item
        state.pending = null;

        if (!state.started) {
          state.started = true;
          state.deadlineAt =
            deadlineMs === Number.POSITIVE_INFINITY
              ? Number.POSITIVE_INFINITY
              : this.#now() + deadlineMs;
        }

        const combo = comboKey(target.address, target.generation);
        if (state.seen.has(combo)) {
          finishFailed(
            state,
            'cycle',
            `forwarding cycle: ${describeAttempt(target)} was already attempted`,
          );
          return undefined;
        }
        if (state.attemptCount >= maxAttempts) {
          finishFailed(
            state,
            'attempt-budget',
            `attempt budget of ${maxAttempts} exhausted; ` +
              `next would have been ${describeAttempt(target)}`,
          );
          return undefined;
        }
        if (this.#now() >= state.deadlineAt) {
          finishFailed(
            state,
            'deadline',
            `deadline of ${deadlineMs}ms exhausted after ${state.attemptCount} ` +
              `attempts; next would have been ${describeAttempt(target)}`,
          );
          return undefined;
        }

        state.seen.add(combo);
        state.attemptCount += 1;
        return {
          id: state.index,
          key: state.key,
          payload: state.payload,
          attempt: state.attemptCount,
        };
      };

      // Plan this round. Every ready item resolves its route against the
      // shared table as it stands now; items landing on the same owner
      // generation merge into one delivery. Groups then dispatch concurrently,
      // so an item waiting on its same-key predecessor never holds back other
      // keys.
      const groups = new Map<string, DeliveryEntry<TPayload>[]>();
      for (const state of states) {
        if (state.done || planned.has(state) || !isPredecessorSettled(state)) {
          continue;
        }
        planned.add(state);

        // A hint may have pinned this item's next hop; otherwise the shared
        // table — including hints learned in earlier rounds — decides.
        const target: NextAttempt = state.pending ?? this.#routeFor(state.key);
        const entry = planAttempt(state, target);
        if (entry === undefined) continue;

        const groupKey = comboKey(target.address, target.generation);
        const bucket = groups.get(groupKey);
        if (bucket === undefined) {
          groups.set(groupKey, [{ state, target, entry }]);
        } else {
          bucket.push({ state, target, entry });
        }
      }

      // Nothing was dispatched: the remaining items are either waiting on a
      // predecessor or were all finished by the budget/cycle checks above.
      if (groups.size === 0) continue;

      await Promise.all(
        [...groups.values()].map(async (entries) => {
          const address = entries[0].target.address;
          const generation = entries[0].target.generation;

          dispatches.push({
            round,
            address,
            generation,
            entries: entries.map((delivery) => ({
              id: delivery.entry.id,
              key: delivery.entry.key,
              attempt: delivery.entry.attempt,
            })),
            outcome: 'delivered',
          });
          const dispatchIndex = dispatches.length - 1;

          const finiteDeadlines = entries
            .map((delivery) => delivery.state.deadlineAt)
            .filter((deadline) => deadline !== Number.POSITIVE_INFINITY);
          const abortAt =
            finiteDeadlines.length === 0
              ? Number.POSITIVE_INFINITY
              : Math.min(...finiteDeadlines);

          const controller = new AbortController();
          const timer = this.#armDeadline(controller, abortAt);

          let raw: unknown;
          try {
            raw = await batchTransport.sendBatch(
              {
                address,
                generation,
                entries: entries.map((delivery) => delivery.entry),
              },
              controller.signal,
            );
          } catch (error) {
            const timedOut =
              controller.signal.aborted ||
              (abortAt !== Number.POSITIVE_INFINITY && this.#now() >= abortAt);
            const reason: BatchUnknownReason = timedOut
              ? 'deadline'
              : 'transport-error';
            for (const delivery of entries) {
              recordAttempt(
                delivery.state,
                delivery.target,
                'error',
                error instanceof Error ? error.message : String(error),
              );
              finishUnknown(
                delivery.state,
                reason,
                `no usable reply for ${describeAttempt(delivery.target)}: ` +
                  (error instanceof Error ? error.message : String(error)),
                error,
              );
            }
            dispatches[dispatchIndex] = {
              ...dispatches[dispatchIndex],
              outcome: timedOut ? 'deadline' : 'transport-error',
            };
            return;
          } finally {
            if (timer !== undefined) clearTimeout(timer);
          }

          const byId = parseBatchReply(raw);
          if (byId === null) {
            for (const delivery of entries) {
              recordAttempt(
                delivery.state,
                delivery.target,
                'error',
                'batch transport returned an unusable reply',
              );
              finishUnknown(
                delivery.state,
                'malformed-response',
                `batch transport returned an unusable reply for ` +
                  describeAttempt(delivery.target),
              );
            }
            dispatches[dispatchIndex] = {
              ...dispatches[dispatchIndex],
              outcome: 'malformed-reply',
            };
            return;
          }

          for (const delivery of entries) {
            const state = delivery.state;
            const target = delivery.target;

            const found = byId.get(delivery.entry.id);
            const response =
              found === null || found === undefined
                ? undefined
                : (found as { response?: unknown }).response;

            if (response === undefined) {
              // The reply for this operation is missing: the transport cannot
              // prove non-execution, so the result is unknown.
              recordAttempt(
                state,
                target,
                'error',
                'reply for this operation was lost',
              );
              finishUnknown(
                state,
                'reply-lost',
                `reply from ${describeAttempt(target)} was lost; result unknown`,
              );
              continue;
            }

            if (response === null || typeof response !== 'object') {
              recordAttempt(
                state,
                target,
                'error',
                'transport returned a non-object response',
              );
              finishUnknown(
                state,
                'malformed-response',
                `transport returned a non-object response (from ${describeAttempt(target)})`,
              );
              continue;
            }

            const typed = response as Partial<TransportResponse>;

            if (typed.kind === 'ok') {
              recordAttempt(state, target, 'ok');
              finishOk(state, (typed as ExecutedResponse).value, target);
              continue;
            }

            if (typed.kind !== 'redirect') {
              const kind = String((typed as { kind?: unknown }).kind);
              recordAttempt(state, target, 'error', `unknown response kind ${kind}`);
              finishUnknown(
                state,
                'malformed-response',
                `unknown response kind ${kind} (from ${describeAttempt(target)})`,
              );
              continue;
            }

            const hint = (typed as RedirectResponse).hint;
            if (hint === null || typeof hint !== 'object') {
              recordAttempt(state, target, 'error', 'redirect carried no hint');
              finishFailed(
                state,
                'malformed-response',
                `redirect carried no hint (from ${describeAttempt(target)})`,
              );
              continue;
            }

            if (hint.kind === 'temporary') {
              const invalidReason = validateTemporaryHint(hint as TemporaryHint);
              if (invalidReason !== null) {
                state.hints.push({
                  kind: 'temporary',
                  address:
                    typeof (hint as TemporaryHint).address === 'string'
                      ? (hint as TemporaryHint).address
                      : '',
                  status: 'invalid',
                  message: invalidReason,
                });
                recordAttempt(state, target, 'error', invalidReason);
                finishFailed(
                  state,
                  'invalid-hint',
                  `invalid temporary hint from ${describeAttempt(target)}: ${invalidReason}`,
                );
                continue;
              }

              const temporary: TemporaryHint = hint as TemporaryHint;
              state.hints.push({
                kind: 'temporary',
                address: temporary.address,
                status: 'followed',
                message: `forwarding operation #${state.index} only to ${temporary.address}`,
              });
              recordAttempt(state, target, 'redirect');
              // Pins this item alone; the shared table is untouched.
              state.pending = {
                address: temporary.address,
                generation: null,
                source: 'temporary-hint',
              };
              continue;
            }

            if (hint.kind === 'permanent') {
              const invalidReason = validatePermanentHint(hint as PermanentHint);
              if (invalidReason !== null) {
                state.hints.push({
                  kind: 'permanent',
                  address:
                    typeof (hint as PermanentHint).address === 'string'
                      ? (hint as PermanentHint).address
                      : '',
                  status: 'invalid',
                  message: invalidReason,
                });
                recordAttempt(state, target, 'error', invalidReason);
                finishFailed(
                  state,
                  'invalid-hint',
                  `invalid permanent hint from ${describeAttempt(target)}: ${invalidReason}`,
                );
                continue;
              }

              const permanent: PermanentHint = hint as PermanentHint;
              const applied = this.#router.applyPermanentHint(permanent);
              state.hints.push({
                kind: 'permanent',
                address: permanent.address,
                generation: permanent.generation,
                start: permanent.start,
                end: permanent.end,
                status: applied.status,
                message: applied.message,
              });

              if (applied.status === 'conflict' || applied.status === 'invalid') {
                recordAttempt(state, target, 'error', applied.message);
                finishFailed(
                  state,
                  applied.status === 'conflict' ? 'route-conflict' : 'invalid-hint',
                  applied.message,
                );
                continue;
              }

              recordAttempt(state, target, 'redirect');

              // Judge this key by its own range and generation. Re-resolve from
              // the table, which is now the source of truth for this key and
              // also for any other entry not yet sent.
              const route: RouteSegment = this.#router.lookup(state.key);
              const routeCombo = comboKey(route.address, route.generation);
              if (routeCombo !== comboKey(target.address, target.generation)) {
                state.pending = {
                  address: route.address,
                  generation: route.generation,
                  source: 'permanent-hint',
                };
              } else {
                state.pending = null;
              }
              continue;
            }

            recordAttempt(
              state,
              target,
              'error',
              `unknown hint kind ${String((hint as OwnerHint).kind)}`,
            );
            finishFailed(
              state,
              'malformed-response',
              `unknown hint kind ${String((hint as OwnerHint).kind)} ` +
                `(from ${describeAttempt(target)})`,
            );
          }
        }),
      );
    }

    // Every item must end in a terminal state; guard against an unplanned gap.
    for (const state of states) {
      if (!state.done) {
        finishUnknown(
          state,
          'reply-lost',
          `operation #${state.index} on key ${state.key} was never resolved`,
        );
      }
    }

    return {
      results: states.map((state) => state.result as BatchItemResult<TValue>),
      dispatches,
    };
  }

  #routeFor(key: number): NextAttempt {
    const segment: RouteSegment = this.#router.lookup(key);
    return {
      address: segment.address,
      generation: segment.generation,
      source: 'route',
    };
  }

  #armDeadline(
    controller: AbortController,
    deadlineAt: number,
  ): ReturnType<typeof setTimeout> | undefined {
    if (deadlineAt === Number.POSITIVE_INFINITY) return undefined;
    // setTimeout clamps and warns above 2^31-1 ms; clamp explicitly.
    const MAX_TIMER = 2_147_483_647;
    const remaining = Math.min(MAX_TIMER, Math.max(0, deadlineAt - this.#now()));
    return setTimeout(() => {
      controller.abort(new Error('deadline exceeded'));
    }, remaining);
  }
}
