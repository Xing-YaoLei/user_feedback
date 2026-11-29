/**
 * Request mirroring for Node.js.
 *
 * The request body is a one-shot byte stream. It is read exactly once; each
 * chunk is written to the primary exchange (the only outward response path)
 * and, when a mirror was enabled in time, appended to a bounded mirror queue in
 * the same order.
 *
 * Guarantees, in lifecycle order:
 *
 *  1. Mirror preparation never delays the primary call. If preparation has not
 *     resolved when the first body chunk arrives, the mirror is abandoned; a
 *     late adapter result is still closed and its resources reclaimed.
 *  2. The primary sink is the only backpressure source. Mirror consumption runs
 *     on its own path and is never awaited by the primary pump.
 *  3. If the mirror queue grows past `maxLagBytes`, the mirror is cancelled
 *     synchronously and recorded as truncated. The primary read never pauses
 *     for it to catch up.
 *  4. Mirror failure, timeout and cleanup cannot change the primary response.
 *  5. Cancelling the primary request notifies both sides.
 *  6. The primary response is returned without waiting for the mirror.
 *  7. Concurrency counts adapters that have not actually exited: a cancelled
 *     mirror keeps its slot until its exit is observed, and a new mirror is
 *     skipped while the limit is reached.
 *  8. Status distinguishes `not-started`, `complete`, `truncated` and
 *     `still-cleaning`. `complete` requires every input byte to have been
 *     consumed by the mirror *and* the end-of-input marker to have been
 *     delivered; an early success response header is never sufficient.
 */

import type { Readable } from 'node:stream';

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Raised when the caller cancels (or externally aborts) the primary request. */
export class RequestAbortedError extends Error {
  readonly code = 'ERR_REQUEST_ABORTED';
  constructor(message = 'request aborted') {
    super(message);
    this.name = 'RequestAbortedError';
  }
}

/** Delivered to a mirror input stream when the mirror is stopped early. */
export class MirrorCancelledError extends Error {
  readonly code = 'ERR_MIRROR_CANCELLED';
  readonly reason: StopReason;
  constructor(reason: StopReason) {
    super(reason.message);
    this.name = 'MirrorCancelledError';
    this.reason = reason;
  }
}

// ---------------------------------------------------------------------------
// Adapter contracts
// ---------------------------------------------------------------------------

export type ByteChunk = Uint8Array | string;

export interface PrimaryRequest {
  /** Request metadata, passed to both adapters. */
  readonly headers?: Record<string, string>;
  /** One-shot source. Called exactly once, when the primary pump starts. */
  readonly read?: (
    signal: AbortSignal,
  ) => AsyncIterable<ByteChunk> | Promise<AsyncIterable<ByteChunk>>;
  /** Alternative one-shot source; a Node Readable is consumed once. */
  readonly body?: Readable | AsyncIterable<ByteChunk>;
  /** External cancellation. Aborts the primary exchange and the mirror. */
  readonly signal?: AbortSignal;
}

export interface PrimaryResponse {
  readonly status: number;
  readonly headers?: Record<string, string>;
  /** Returned untouched; the mirror never wraps or delays it. */
  readonly body?: AsyncIterable<ByteChunk> | Readable;
}

/**
 * The primary side of a request. `send` should resolve as soon as the exchange
 * exists so the engine can pump the body. `write` is awaited per chunk and is
 * the single backpressure source for the primary chain.
 */
export interface PrimaryExchange {
  write(chunk: Uint8Array): void | Promise<void>;
  end(): void | Promise<void>;
  /** The one and only outward response. */
  readonly response: Promise<PrimaryResponse>;
  /** Optional cleanup invoked on every terminal primary path. */
  close?(): void | Promise<void>;
}

export interface PrimaryAdapter {
  send(request: PrimaryRequest, signal: AbortSignal): PrimaryExchange | Promise<PrimaryExchange>;
}

export interface MirrorRequest {
  readonly headers: Record<string, string>;
  /**
   * The exact byte stream, in the same order as the primary path. It is
   * demand-driven: bytes count as forwarded only when the adapter pulls them,
   * which is what makes lag observable and bounded.
   */
  readonly input: AsyncIterable<Uint8Array>;
  readonly signal: AbortSignal;
}

/**
 * A mirror may resolve `send` as soon as a response status exists (possibly
 * long before the body is written) and expose `exited` (or a `body` iterable)
 * that completes only once the adapter has released its resources. `close` is
 * emergency cleanup and is called whenever the mirror is stopped.
 */
export interface MirrorResponse {
  readonly status: number;
  readonly headers?: Record<string, string>;
  /** Resolves when the adapter has actually exited. */
  readonly exited?: Promise<void>;
  /** Alternative exit signal: drained to completion, contents discarded. */
  readonly body?: AsyncIterable<ByteChunk> | Readable;
  close?(): void | Promise<void>;
}

export interface MirrorAdapter {
  send(request: MirrorRequest): MirrorResponse | Promise<MirrorResponse>;
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

export type StopKind =
  | 'no-adapter'
  | 'capacity'
  | 'abandoned-before-start'
  | 'prepare-failed'
  | 'lag'
  | 'mirror-error'
  | 'incomplete-input'
  | 'timeout'
  | 'primary-cancelled'
  | 'primary-failed'
  | 'disposed';

export interface StopReason {
  readonly kind: StopKind;
  readonly message: string;
  readonly error?: unknown;
}

/**
 * `not-started`   the mirror never ran for this request
 * `still-cleaning` the mirror started and its resources are still held
 * `complete`      every input byte consumed, END delivered, exit observed
 *                  (when the adapter exposes one)
 * `truncated`     stopped after starting, and its resources were released
 */
export type MirrorState = 'not-started' | 'complete' | 'truncated' | 'still-cleaning';
export type MirrorOutcome = 'complete' | 'truncated' | null;

export interface MirrorStatus {
  readonly id: number | null;
  readonly state: MirrorState;
  /** Terminal classification as soon as it is decided. */
  readonly outcome: MirrorOutcome;
  readonly stopReason?: StopReason;
  /** True as soon as the attempt has been classified as truncated. */
  readonly truncated: boolean;
  readonly started: boolean;
  readonly prepared: boolean;
  /** Preparation lost the race with the first body chunk. */
  readonly abandoned: boolean;
  readonly allBytesForwarded: boolean;
  readonly endDelivered: boolean;
  /** Every input byte consumed by the mirror and END delivered. */
  readonly allInputDelivered: boolean;
  readonly totalInputBytes: number;
  readonly forwardedBytes: number;
  readonly bufferedBytes: number;
  readonly maxBufferedBytes: number;
  readonly maxLagBytes: number;
  /** The adapter reported an exit (or, with no exit signal, input completed). */
  readonly exitObserved: boolean;
  /** The attempt still holds a concurrency slot. */
  readonly cleanupPending: boolean;
  readonly mirrorStatusCode?: number;
}

export interface ForwardResult {
  /** The one and only outward response: the primary one. */
  readonly response: PrimaryResponse;
  /** Mirror status snapshot at the moment the primary request settled. */
  readonly mirror: MirrorStatus;
  /**
   * Resolve once the mirror's status is final. The primary path never calls
   * this. It can resolve with `cleanupPending: true` when the adapter has not
   * reported an exit within its budget; the concurrency slot is then still
   * held and is released only when the adapter actually exits.
   */
  waitForMirror(): Promise<MirrorStatus>;
}

export interface MirrorEngineOptions {
  /** Unconsumed mirror bytes allowed before the mirror is truncated. */
  readonly maxLagBytes?: number;
  /** Budget for mirror preparation to resolve before the mirror is abandoned. */
  readonly mirrorTimeoutMs?: number;
  /**
   * Budget for observing an adapter exit after the mirror is stopped or its
   * input ended. Defaults to `mirrorTimeoutMs`. A slot is not released before
   * the adapter exits; this budget only bounds how long `waitForMirror()`
   * waits before reporting the status with `cleanupPending: true`.
   */
  readonly cleanupGraceMs?: number;
  /** Mirrors that have not actually exited count against this limit. */
  readonly maxConcurrentMirrors?: number;
  readonly onMirrorStart?: (status: MirrorStatus) => void;
  readonly onMirrorStop?: (status: MirrorStatus) => void;
  readonly onMirrorSettled?: (status: MirrorStatus) => void;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as AsyncIterable<unknown>)[Symbol.asyncIterator] === 'function'
  );
}

function isThenable<T>(value: T | Promise<T>): value is Promise<T> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as Promise<T>).then === 'function'
  );
}

function toBytes(chunk: unknown): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk;
  if (typeof chunk === 'string') return new TextEncoder().encode(chunk);
  if (ArrayBuffer.isView(chunk)) {
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  throw new TypeError('body chunks must be strings, Buffers or Uint8Arrays');
}

async function runQuietly(fn: () => unknown): Promise<void> {
  try {
    await fn();
  } catch {
    // Cleanup and observation never leak into the primary path.
  }
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new RequestAbortedError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new RequestAbortedError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Wraps a byte source so it can be iterated exactly once. This is the
 * "one-shot byte stream" entry point: a second consumer gets a clear error
 * instead of a silently empty stream.
 */
export function oneShotStream(
  source: AsyncIterable<ByteChunk> | Iterable<ByteChunk>,
): AsyncIterable<Uint8Array> {
  let used = false;
  return {
    [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
      if (used) throw new Error('request byte stream can only be consumed once');
      used = true;
      const asyncSource = isAsyncIterable(source) ? source : null;
      const syncSource = asyncSource ? null : (source as Iterable<ByteChunk>);
      const asyncIterator = asyncSource ? asyncSource[Symbol.asyncIterator]() : null;
      const syncIterator = syncSource ? syncSource[Symbol.iterator]() : null;
      return {
        async next(): Promise<IteratorResult<Uint8Array>> {
          const step = asyncIterator
            ? await asyncIterator.next()
            : (syncIterator as Iterator<ByteChunk>).next();
          if (step.done) return { done: true, value: undefined };
          return { done: false, value: toBytes(step.value) };
        },
        async return(): Promise<IteratorResult<Uint8Array>> {
          await (asyncIterator
            ? asyncIterator.return?.()
            : (syncIterator as Iterator<ByteChunk>).return?.());
          return { done: true, value: undefined };
        },
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Demand-driven mirror input queue
// ---------------------------------------------------------------------------

/**
 * Holds bytes for the mirror until the adapter pulls them. This queue is the
 * only place lag is measured. Overflow is reported synchronously from `push`,
 * so the primary pump never yields to it.
 */
class MirrorInputQueue implements AsyncIterable<Uint8Array> {
  private chunks: Uint8Array[] = [];
  private buffered = 0;
  private highWater = 0;
  private ended = false;
  private cancelled = false;
  private failure: unknown = null;
  private wake: (() => void) | null = null;
  private overflowed = false;

  private readonly maxLagBytes: number;
  private readonly onOverflow: (buffered: number) => void;
  private readonly onConsumed: (bytes: number) => void;
  private readonly onEndDelivered: () => void;

  constructor(
    maxLagBytes: number,
    onOverflow: (buffered: number) => void,
    onConsumed: (bytes: number) => void,
    onEndDelivered: () => void,
  ) {
    this.maxLagBytes = maxLagBytes;
    this.onOverflow = onOverflow;
    this.onConsumed = onConsumed;
    this.onEndDelivered = onEndDelivered;
  }

  push(chunk: Uint8Array): void {
    if (this.cancelled || this.ended) return;
    this.chunks.push(chunk);
    this.buffered += chunk.byteLength;
    if (this.buffered > this.highWater) this.highWater = this.buffered;
    if (!this.overflowed && this.buffered > this.maxLagBytes) {
      this.overflowed = true;
      // Synchronous truncation. The primary pump never waits for this.
      this.onOverflow(this.buffered);
      return;
    }
    this.wakeUp();
  }

  end(): void {
    if (this.cancelled || this.ended) return;
    this.ended = true;
    this.wakeUp();
  }

  cancel(error: unknown): void {
    if (this.cancelled) return;
    this.cancelled = true;
    this.failure = error;
    this.chunks = [];
    this.buffered = 0;
    this.wakeUp();
  }

  get pendingBytes(): number {
    return this.buffered;
  }

  get maxBuffered(): number {
    return this.highWater;
  }

  private wakeUp(): void {
    const wake = this.wake;
    this.wake = null;
    if (wake) wake();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array> {
    while (true) {
      if (this.failure) throw this.failure;
      if (this.cancelled) return;
      if (this.chunks.length > 0) {
        const chunk = this.chunks.shift()!;
        this.buffered -= chunk.byteLength;
        this.onConsumed(chunk.byteLength);
        yield chunk;
        continue;
      }
      if (this.ended) {
        this.onEndDelivered();
        return;
      }
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
  }
}

// ---------------------------------------------------------------------------
// One mirror attempt
// ---------------------------------------------------------------------------

interface AttemptHooks {
  onStart(status: MirrorStatus): void;
  onStop(status: MirrorStatus): void;
  onSettled(status: MirrorStatus): void;
  onSlotReleased(): void;
}

/**
 * Lifecycle of a single mirror attempt.
 *
 * Two independent completion conditions are tracked:
 *  - `statusFinal`: the outcome has been decided and reported (`settle`), which
 *    resolves `waitForMirror()`. It may happen while the adapter is still
 *    running (e.g. a never-exiting adapter after cancellation).
 *  - `slotHeld`: the concurrency slot. It is released only once the adapter has
 *    actually exited (or, for an adapter with no exit signal, once its input is
 *    fully delivered and its response closed).
 */
class MirrorAttempt {
  readonly id: number;
  private readonly adapter: MirrorAdapter;
  private readonly headers: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly cleanupGraceMs: number;
  private readonly maxLagBytes: number;
  private readonly hooks: AttemptHooks;
  private readonly controller = new AbortController();
  private readonly queue: MirrorInputQueue;
  private readonly done: Promise<MirrorStatus>;
  private readonly resolveDone: (status: MirrorStatus) => void;

  private launchStarted = false;
  private launchSettled = false;
  private prepared = false;
  private started = false;
  private abandoned = false;
  /** The adapter exposes `exited` or `body`, so an actual exit is observable. */
  private lifecycle = false;
  private exitObserved = false;
  private outcome: MirrorOutcome = null;
  private stopReason: StopReason | null = null;
  private stopNotified = false;
  private response: MirrorResponse | null = null;
  private responseClosed = false;

  private totalInputBytes = 0;
  private forwardedBytes = 0;
  private endDelivered = false;
  private endNotified = false;
  private inputEnded = false;

  private slotHeld = true;
  private statusFinal = false;
  private prepTimer: ReturnType<typeof setTimeout> | null = null;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    id: number,
    headers: Record<string, string>,
    adapter: MirrorAdapter,
    maxLagBytes: number,
    timeoutMs: number,
    cleanupGraceMs: number,
    hooks: AttemptHooks,
  ) {
    this.id = id;
    this.headers = headers;
    this.adapter = adapter;
    this.maxLagBytes = maxLagBytes;
    this.timeoutMs = timeoutMs;
    this.cleanupGraceMs = cleanupGraceMs;
    this.hooks = hooks;
    this.queue = new MirrorInputQueue(
      maxLagBytes,
      (buffered) => this.onOverflow(buffered),
      (bytes) => {
        this.forwardedBytes += bytes;
      },
      () => {
        if (this.endNotified) return;
        this.endNotified = true;
        this.endDelivered = true;
        this.maybeComplete();
      },
    );
    let resolveDone!: (status: MirrorStatus) => void;
    this.done = new Promise<MirrorStatus>((resolve) => {
      resolveDone = resolve;
    });
    this.resolveDone = resolveDone;
    this.prepTimer = setTimeout(() => this.onPrepTimeout(), this.timeoutMs);
  }

  // -- preparation ----------------------------------------------------------

  /**
   * Starts preparation at most once, on a microtask from the primary call. It
   * is never awaited, so it cannot delay the primary path.
   */
  start(): void {
    if (this.launchStarted) return;
    this.launchStarted = true;
    if (this.abandoned || this.statusFinal) {
      // The primary path already gave up on this mirror; never launch it, and
      // nothing is held because no adapter was ever called.
      this.launchSettled = true;
      this.releaseSlot();
      this.settle();
      return;
    }
    let result: MirrorResponse | Promise<MirrorResponse>;
    try {
      result = this.adapter.send({
        headers: this.headers,
        input: this.queue,
        signal: this.controller.signal,
      });
    } catch (error) {
      this.prepareFailed(error);
      return;
    }
    if (isThenable(result)) {
      result.then(
        (response) => this.onPrepared(response),
        (error) => this.prepareFailed(error),
      );
      return;
    }
    this.onPrepared(result);
  }

  private onPrepared(response: MirrorResponse): void {
    this.clearPrepTimer();
    this.launchSettled = true;
    this.response = response;
    if (this.abandoned) {
      // Late result after abandonment: close it and reclaim the slot once its
      // exit is actually observed (bounded by the settle timer).
      this.closeResponse();
      this.observeLateExit(response);
      this.startSettleTimer();
      return;
    }
    if (this.statusFinal) {
      this.closeResponse();
      this.releaseSlot();
      return;
    }
    this.prepared = true;
    this.started = true;
    this.lifecycle = Boolean(response.exited) || isAsyncIterable(response.body);
    this.hooks.onStart(this.status());
    this.observeExit(response);
    if (this.inputEnded) {
      this.queue.end();
      this.startSettleTimer();
      this.maybeComplete();
    }
  }

  private prepareFailed(error: unknown): void {
    this.clearPrepTimer();
    this.launchSettled = true;
    if (this.statusFinal) {
      this.releaseSlot();
      return;
    }
    if (!this.abandoned) {
      this.abandoned = true;
      this.stopReason = {
        kind: 'prepare-failed',
        message: `mirror preparation failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
        error,
      };
      this.notifyStop();
    }
    this.queue.cancel(new MirrorCancelledError(this.stopReason!));
    this.releaseSlot();
    this.settle();
  }

  private observeLateExit(response: MirrorResponse): void {
    if (response.exited) {
      response.exited.then(
        () => this.noteLateExit(),
        () => this.noteLateExit(),
      );
      return;
    }
    if (response.body && isAsyncIterable(response.body)) {
      this.drain(response.body).then(
        () => this.noteLateExit(),
        () => this.noteLateExit(),
      );
      return;
    }
    // Nothing beyond close() to wait for; the adapter has been told to stop.
    this.noteLateExit();
  }

  private noteLateExit(): void {
    // The status may already be final (the settle timer expired while a late
    // preparation was outstanding), but the slot must still be released once
    // the adapter has actually exited.
    this.exitObserved = true;
    this.releaseSlot();
    this.settle();
  }

  // -- input ----------------------------------------------------------------

  offer(chunk: Uint8Array): void {
    this.totalInputBytes += chunk.byteLength;
    if (this.statusFinal || this.outcome !== null) return;
    if (!this.prepared) {
      // The deadline for preparation is the first body chunk.
      this.abandonBeforeStart({
        kind: 'abandoned-before-start',
        message: 'mirror preparation did not complete before the first body chunk',
      });
      return;
    }
    this.queue.push(chunk);
  }

  finishInput(completed: boolean, reason: StopReason | null): void {
    this.inputEnded = true;
    if (this.statusFinal) return;
    if (!completed) {
      this.interrupt(
        reason ?? { kind: 'incomplete-input', message: 'primary input did not complete' },
      );
      return;
    }
    if (!this.prepared) {
      // A non-empty body would already have abandoned the attempt at its first
      // chunk. An empty body lets preparation finish, bounded by its timer.
      return;
    }
    if (this.outcome === null) {
      this.queue.end();
      this.startSettleTimer();
      this.maybeComplete();
    }
  }

  /** Primary-side interruption: cancellation, failure, or engine teardown. */
  interrupt(reason: StopReason): void {
    if (this.outcome === 'complete' || this.statusFinal) return;
    if (!this.prepared) {
      if (!this.abandoned) this.abandonBeforeStart(reason);
      return;
    }
    this.truncate(reason);
    this.cancelInternals();
  }

  // -- stopping -------------------------------------------------------------

  private abandonBeforeStart(reason: StopReason): void {
    if (this.prepared || this.abandoned || this.statusFinal) return;
    this.abandoned = true;
    this.stopReason = reason;
    this.notifyStop();
    this.queue.cancel(new MirrorCancelledError(reason));
    try {
      this.controller.abort(reason);
    } catch {
      // Abort listeners are isolated from delivery.
    }
    if (this.response) this.closeResponse();
    this.startSettleTimer();
  }

  private onPrepTimeout(): void {
    this.prepTimer = null;
    if (this.statusFinal) return;
    if (!this.prepared && !this.abandoned) {
      this.abandonBeforeStart({
        kind: 'timeout',
        message: `mirror preparation exceeded ${this.timeoutMs}ms`,
      });
    }
    if (this.abandoned && !this.launchStarted) {
      // No adapter was ever invoked; nothing is held.
      this.launchSettled = true;
      this.releaseSlot();
      this.settle();
    }
    // Otherwise the late result (or the settle timer) finishes the attempt.
  }

  private onOverflow(buffered: number): void {
    if (this.statusFinal || this.outcome !== null) return;
    this.truncate({
      kind: 'lag',
      message: `mirror lag exceeded ${this.maxLagBytes} bytes (buffered ${buffered})`,
    });
    this.cancelInternals();
  }

  private truncate(reason: StopReason): void {
    if (this.outcome !== null) return;
    this.outcome = 'truncated';
    this.stopReason = reason;
    this.notifyStop();
  }

  private cancelInternals(): void {
    this.queue.cancel(
      new MirrorCancelledError(
        this.stopReason ?? { kind: 'timeout', message: 'mirror cancelled' },
      ),
    );
    try {
      this.controller.abort(this.stopReason ?? new Error('mirror cancelled'));
    } catch {
      // Abort listeners are isolated from delivery.
    }
    this.closeResponse();
    this.startSettleTimer();
    if (!this.lifecycle) {
      // Without an exit signal, abort + close is the strongest cleanup
      // evidence the adapter offers.
      this.exitObserved = true;
      this.releaseSlot();
      this.settle();
    }
  }

  private startSettleTimer(): void {
    if (this.settleTimer || this.statusFinal) return;
    this.settleTimer = setTimeout(() => this.onSettleTimeout(), this.cleanupGraceMs);
    if (typeof this.settleTimer.unref === 'function') this.settleTimer.unref();
  }

  /** The observation budget for a stopped or completed attempt expired. */
  private onSettleTimeout(): void {
    this.settleTimer = null;
    if (this.statusFinal) return;
    if (!this.started) {
      // Abandoned before start. If the adapter never answered, its resources
      // are still held; report the attempt and leave the slot held until the
      // late result is actually reclaimed. Otherwise nothing is held.
      if (this.launchSettled) this.releaseSlot();
      this.settle();
      return;
    }
    if (this.outcome === null) {
      this.truncate({
        kind: 'timeout',
        message: `mirror did not exit within its cleanup budget (${this.cleanupGraceMs}ms)`,
      });
      this.queue.cancel(new MirrorCancelledError(this.stopReason!));
      try {
        this.controller.abort(this.stopReason);
      } catch {
        // Abort listeners are isolated from delivery.
      }
      this.closeResponse();
    }
    if (!this.lifecycle) {
      this.exitObserved = true;
      this.releaseSlot();
    }
    // With an exit signal the slot stays held until the adapter actually
    // exits; the reported status is final now so callers are not blocked.
    this.settle();
  }

  // -- exit observation -----------------------------------------------------

  private observeExit(response: MirrorResponse): void {
    if (response.exited) {
      response.exited.then(
        () => this.noteExit(),
        (error) => {
          this.truncate({
            kind: 'mirror-error',
            message: `mirror failed: ${error instanceof Error ? error.message : String(error)}`,
            error,
          });
          this.noteExit();
        },
      );
      return;
    }
    if (response.body && isAsyncIterable(response.body)) {
      this.drain(response.body).then(
        () => this.noteExit(),
        (error) => {
          this.truncate({
            kind: 'mirror-error',
            message: `mirror failed: ${error instanceof Error ? error.message : String(error)}`,
            error,
          });
          this.noteExit();
        },
      );
      return;
    }
    // No exit signal: completion is established by consuming the whole input.
  }

  private async drain(body: AsyncIterable<ByteChunk>): Promise<void> {
    for await (const chunk of body) {
      // Contents are discarded; completion proves the adapter exited.
      void (typeof chunk === 'string' ? chunk.length : chunk.byteLength);
    }
  }

  private noteExit(): void {
    if (this.statusFinal) {
      this.releaseSlot();
      return;
    }
    if (this.exitObserved) return;
    this.exitObserved = true;
    this.closeResponse();
    this.maybeComplete();
    if (this.outcome === null) {
      this.truncate({
        kind: 'incomplete-input',
        message: 'mirror exited before the complete input was delivered',
      });
    }
    this.releaseSlot();
    this.settle();
  }

  private maybeComplete(): void {
    if (this.outcome !== null || this.statusFinal) return;
    if (!this.endDelivered) return;
    // Completion requires the mirror to have consumed every input byte and to
    // have received the end-of-input marker. An early success header is not
    // evidence of either.
    if (this.forwardedBytes !== this.totalInputBytes) return;
    if (this.lifecycle && !this.exitObserved) {
      // An exit signal exists: wait for the adapter to actually finish before
      // the slot is released. `noteExit` (or the settle timer) resolves it.
      return;
    }
    this.outcome = 'complete';
    if (!this.lifecycle) {
      // With no exit signal, a fully consumed input plus close() is the
      // strongest completion evidence the adapter offers.
      this.closeResponse();
      this.exitObserved = true;
    }
    this.releaseSlot();
    this.settle();
  }

  // -- completion -----------------------------------------------------------

  private releaseSlot(): void {
    if (!this.slotHeld) return;
    this.slotHeld = false;
    this.hooks.onSlotReleased();
  }

  private settle(): void {
    if (this.statusFinal) return;
    // An attempt that has not been classified yet cannot settle: it is either
    // still preparing or still running.
    if (this.outcome === null && !this.abandoned) return;
    this.statusFinal = true;
    this.clearPrepTimer();
    if (this.settleTimer) {
      clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
    const status = this.status();
    this.hooks.onSettled(status);
    this.resolveDone(status);
  }

  private closeResponse(): void {
    if (this.responseClosed) return;
    const response = this.response;
    if (!response || typeof response.close !== 'function') return;
    this.responseClosed = true;
    void runQuietly(() => response.close!());
  }

  private notifyStop(): void {
    if (this.stopNotified) return;
    this.stopNotified = true;
    this.hooks.onStop(this.status());
  }

  private clearPrepTimer(): void {
    if (this.prepTimer) {
      clearTimeout(this.prepTimer);
      this.prepTimer = null;
    }
  }

  // -- status ---------------------------------------------------------------

  status(): MirrorStatus {
    // Four distinct, reachable answers:
    //   not-started     the mirror never started (skipped, abandoned before
    //                   start, or preparation failed); a pending late adapter
    //                   result is reported through `cleanupPending`
    //   still-cleaning  started, running, and no stop decision yet
    //   complete        every input byte consumed, END delivered, and (when
    //                   the adapter exposes one) its exit observed
    //   truncated       stopped after starting (lag / error / timeout /
    //                   cancellation); decided immediately, with
    //                   `cleanupPending` saying whether its adapter has
    //                   actually exited
    let state: MirrorState;
    if (this.outcome === 'complete') {
      state = 'complete';
    } else if (this.outcome === 'truncated') {
      state = 'truncated';
    } else if (this.started) {
      state = 'still-cleaning';
    } else {
      state = 'not-started';
    }

    return {
      id: this.id,
      state,
      outcome: this.outcome,
      stopReason: this.stopReason ?? undefined,
      truncated: this.outcome === 'truncated',
      started: this.started,
      prepared: this.prepared,
      abandoned: this.abandoned,
      allBytesForwarded: this.forwardedBytes === this.totalInputBytes,
      endDelivered: this.endDelivered,
      allInputDelivered:
        this.forwardedBytes === this.totalInputBytes && this.endDelivered,
      totalInputBytes: this.totalInputBytes,
      forwardedBytes: this.forwardedBytes,
      bufferedBytes: this.queue.pendingBytes,
      maxBufferedBytes: this.queue.maxBuffered,
      maxLagBytes: this.maxLagBytes,
      exitObserved: this.exitObserved,
      cleanupPending: this.slotHeld,
      mirrorStatusCode: this.response?.status,
    };
  }

  wait(): Promise<MirrorStatus> {
    return this.done;
  }
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

function skippedStatus(reason: StopReason, maxLagBytes: number): MirrorStatus {
  return {
    id: null,
    state: 'not-started',
    outcome: null,
    stopReason: reason,
    truncated: false,
    started: false,
    prepared: false,
    abandoned: true,
    allBytesForwarded: false,
    endDelivered: false,
    allInputDelivered: false,
    totalInputBytes: 0,
    forwardedBytes: 0,
    bufferedBytes: 0,
    maxBufferedBytes: 0,
    maxLagBytes,
    exitObserved: false,
    cleanupPending: false,
  };
}

interface PumpResult {
  readonly completed: boolean;
  readonly aborted: boolean;
  readonly reason: StopReason | null;
}

/**
 * Entry point. One engine serves many requests; mirror concurrency is tracked
 * across them.
 */
export class RequestMirrorEngine {
  private readonly primary: PrimaryAdapter;
  private readonly mirror: MirrorAdapter | null;
  private readonly maxLagBytes: number;
  private readonly mirrorTimeoutMs: number;
  private readonly cleanupGraceMs: number;
  private readonly maxConcurrentMirrors: number;
  private readonly hooks: MirrorEngineOptions;

  private nextId = 1;
  private readonly active = new Set<MirrorAttempt>();
  private readonly history = new Map<number, MirrorAttempt>();
  private lastCallAttempt: MirrorAttempt | null = null;
  private lastCallSkipped: MirrorStatus | null = null;
  private readonly settleWaiters = new Set<() => void>();
  private disposed = false;

  constructor(
    primary: PrimaryAdapter,
    mirror?: MirrorAdapter | null,
    options: MirrorEngineOptions = {},
  ) {
    if (!primary || typeof primary.send !== 'function') {
      throw new TypeError('primary adapter must implement send()');
    }
    if (mirror !== null && mirror !== undefined && typeof mirror.send !== 'function') {
      throw new TypeError('mirror adapter must implement send()');
    }
    this.primary = primary;
    this.mirror = mirror ?? null;
    this.maxLagBytes = options.maxLagBytes ?? 64 * 1024;
    this.mirrorTimeoutMs = options.mirrorTimeoutMs ?? 5_000;
    this.cleanupGraceMs = options.cleanupGraceMs ?? this.mirrorTimeoutMs;
    this.maxConcurrentMirrors = options.maxConcurrentMirrors ?? 2;
    this.hooks = options;
    if (!(this.maxLagBytes > 0)) throw new RangeError('maxLagBytes must be positive');
    if (!(this.mirrorTimeoutMs > 0)) throw new RangeError('mirrorTimeoutMs must be positive');
    if (!(this.cleanupGraceMs > 0)) throw new RangeError('cleanupGraceMs must be positive');
    if (!(this.maxConcurrentMirrors >= 0)) {
      throw new RangeError('maxConcurrentMirrors must be >= 0');
    }
  }

  // -- public API -----------------------------------------------------------

  /**
   * Sends the request through the primary adapter, mirroring the body when a
   * mirror is enabled in time. Resolves with the primary response only; the
   * mirror is never awaited. Rejects when the primary request fails or the
   * caller cancels.
   */
  async forward(request: PrimaryRequest): Promise<ForwardResult> {
    if (this.disposed) throw new Error('request mirror engine disposed');

    const call = new AbortController();
    const external = request.signal;
    const onExternalAbort = () => {
      const reason = external?.reason;
      call.abort(reason instanceof Error ? reason : new RequestAbortedError());
    };
    if (external) {
      if (external.aborted) throw new RequestAbortedError();
      external.addEventListener('abort', onExternalAbort, { once: true });
    }

    const attempt = this.beginAttempt(request);
    let exchange: PrimaryExchange | null = null;

    try {
      const opening = Promise.resolve(this.primary.send(request, call.signal));
      opening.then(
        (late) => {
          if (call.signal.aborted) void runQuietly(() => late.close?.());
        },
        () => undefined,
      );
      exchange = await raceAbort(opening, call.signal);

      const pump = await this.pumpBody(request, exchange, attempt, call.signal);
      // Hand over the end-of-input marker immediately: the mirror's completion
      // is driven by the request body, not by primary response timing.
      attempt?.finishInput(pump.completed, pump.reason);
      if (!pump.completed) {
        if (pump.aborted) throw new RequestAbortedError();
        throw pump.reason?.error ?? new Error(pump.reason?.message ?? 'primary body failed');
      }

      const response = await raceAbort(Promise.resolve(exchange.response), call.signal);
      // Snapshot the skip status for this call so a later call cannot change
      // what this result's `waitForMirror()` reports.
      const skipped = attempt ? null : this.skippedStatus();
      const status = attempt ? attempt.status() : skipped!;
      return {
        response,
        mirror: status,
        waitForMirror: () =>
          attempt ? attempt.wait() : Promise.resolve(skipped!),
      };
    } catch (error) {
      if (call.signal.aborted) {
        attempt?.interrupt({
          kind: 'primary-cancelled',
          message: 'primary request was cancelled',
        });
      } else {
        attempt?.interrupt({
          kind: 'primary-failed',
          message: `primary request failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
          error,
        });
      }
      if (exchange) void runQuietly(() => exchange!.close?.());
      if (call.signal.aborted && !(error instanceof RequestAbortedError)) {
        throw new RequestAbortedError();
      }
      throw error;
    } finally {
      external?.removeEventListener('abort', onExternalAbort);
    }
  }

  /** Mirrors that have not actually exited (slot holders). */
  activeMirrorCount(): number {
    return this.active.size;
  }

  /** Live status of the most recent call (attempt or skip). */
  lastMirrorStatus(): MirrorStatus | null {
    return this.lastCallAttempt ? this.lastCallAttempt.status() : this.lastCallSkipped;
  }

  getMirrorStatus(id: number): MirrorStatus | null {
    return this.history.get(id)?.status() ?? null;
  }

  getMirrorStatuses(): MirrorStatus[] {
    return [...this.history.values()].map((attempt) => attempt.status());
  }

  /** Cancel every running mirror. Slots stay held until actual adapter exit. */
  cancelMirrors(message = 'cancelled by caller'): void {
    for (const attempt of this.active) {
      attempt.interrupt({ kind: 'disposed', message });
    }
  }

  /** Wait until no mirror holds a slot. Never needed for the primary path. */
  async whenMirrorsSettled(): Promise<void> {
    if (this.active.size === 0) return;
    await new Promise<void>((resolve) => this.settleWaiters.add(resolve));
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.cancelMirrors('engine disposed');
    await this.whenMirrorsSettled();
  }

  // -- internals ------------------------------------------------------------

  private beginAttempt(request: PrimaryRequest): MirrorAttempt | null {
    this.lastCallAttempt = null;
    this.lastCallSkipped = null;
    if (!this.mirror) {
      this.lastCallSkipped = skippedStatus(
        { kind: 'no-adapter', message: 'no mirror adapter configured' },
        this.maxLagBytes,
      );
      return null;
    }
    if (this.active.size >= this.maxConcurrentMirrors) {
      this.lastCallSkipped = skippedStatus(
        {
          kind: 'capacity',
          message: `mirror capacity reached (${this.active.size}/${this.maxConcurrentMirrors}); skipped`,
        },
        this.maxLagBytes,
      );
      this.safeHook(this.hooks.onMirrorStop, this.lastCallSkipped);
      return null;
    }

    const id = this.nextId++;
    const attempt = new MirrorAttempt(
      id,
      { ...(request.headers ?? {}) },
      this.mirror,
      this.maxLagBytes,
      this.mirrorTimeoutMs,
      this.cleanupGraceMs,
      {
        onStart: (status) => this.safeHook(this.hooks.onMirrorStart, status),
        onStop: (status) => this.safeHook(this.hooks.onMirrorStop, status),
        onSettled: (status) => this.safeHook(this.hooks.onMirrorSettled, status),
        onSlotReleased: () => {
          this.active.delete(attempt);
          this.releaseIfIdle();
        },
      },
    );
    this.active.add(attempt);
    this.history.set(id, attempt);
    this.lastCallAttempt = attempt;
    // Preparation is scheduled, never awaited: the primary call proceeds.
    queueMicrotask(() => attempt.start());
    return attempt;
  }

  private safeHook(fn: ((status: MirrorStatus) => void) | undefined, status: MirrorStatus): void {
    if (!fn) return;
    try {
      fn(status);
    } catch {
      // Observation hooks cannot disturb delivery.
    }
  }

  private skippedStatus(): MirrorStatus {
    return (
      this.lastCallSkipped ??
      skippedStatus({ kind: 'no-adapter', message: 'no mirror attempt' }, this.maxLagBytes)
    );
  }

  private releaseIfIdle(): void {
    if (this.active.size > 0) return;
    const waiters = [...this.settleWaiters];
    this.settleWaiters.clear();
    for (const waiter of waiters) waiter();
  }

  private async pumpBody(
    request: PrimaryRequest,
    exchange: PrimaryExchange,
    attempt: MirrorAttempt | null,
    signal: AbortSignal,
  ): Promise<PumpResult> {
    let source: AsyncIterable<unknown>;
    try {
      source = this.openSource(request, signal);
    } catch (error) {
      return {
        completed: false,
        aborted: false,
        reason: {
          kind: 'primary-failed',
          message: `primary body source rejected: ${
            error instanceof Error ? error.message : String(error)
          }`,
          error,
        },
      };
    }
    try {
      for await (const raw of source) {
        if (signal.aborted) {
          return {
            completed: false,
            aborted: true,
            reason: { kind: 'primary-cancelled', message: 'primary request was cancelled' },
          };
        }
        const chunk = toBytes(raw);
        // Mirror hand-off is synchronous and bounded; it is never awaited.
        attempt?.offer(chunk);
        // The primary sink is the sole backpressure source.
        await raceAbort(Promise.resolve(exchange.write(chunk)), signal);
      }
      if (signal.aborted) {
        return {
          completed: false,
          aborted: true,
          reason: { kind: 'primary-cancelled', message: 'primary request was cancelled' },
        };
      }
      await raceAbort(Promise.resolve(exchange.end()), signal);
      return { completed: true, aborted: false, reason: null };
    } catch (error) {
      if (signal.aborted) {
        return {
          completed: false,
          aborted: true,
          reason: { kind: 'primary-cancelled', message: 'primary request was cancelled' },
        };
      }
      return {
        completed: false,
        aborted: false,
        reason: {
          kind: 'primary-failed',
          message: `primary body failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
          error,
        },
      };
    }
  }

  private openSource(request: PrimaryRequest, signal: AbortSignal): AsyncIterable<unknown> {
    const fromStream = (stream: AsyncIterable<unknown>): AsyncIterable<unknown> => ({
      async *[Symbol.asyncIterator]() {
        const iterator = stream[Symbol.asyncIterator]();
        try {
          while (true) {
            if (signal.aborted) return;
            const next = await iterator.next();
            if (next.done) return;
            yield next.value;
          }
        } finally {
          void runQuietly(() => iterator.return?.() ?? undefined);
        }
      },
    });

    if (request.read) {
      return {
        async *[Symbol.asyncIterator]() {
          const iterable = await request.read!(signal);
          yield* fromStream(iterable);
        },
      };
    }
    if (request.body) {
      if (isAsyncIterable(request.body)) return fromStream(request.body);
      throw new TypeError('body must be an async iterable or Readable');
    }
    return {
      async *[Symbol.asyncIterator]() {
        // No body: an empty stream.
      },
    };
  }
}

export function createRequestMirror(
  primary: PrimaryAdapter,
  mirror?: MirrorAdapter | null,
  options?: MirrorEngineOptions,
): RequestMirrorEngine {
  return new RequestMirrorEngine(primary, mirror ?? null, options);
}
