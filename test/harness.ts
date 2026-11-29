/**
 * Local synthetic adapters for the test suite. Everything runs in-process:
 * there is no network, no external service and no fixture on disk.
 */

import type {
  MirrorAdapter,
  MirrorRequest,
  MirrorResponse,
  PrimaryAdapter,
  PrimaryExchange,
  PrimaryRequest,
  PrimaryResponse,
} from '../src/index.ts';

export const encoder = new TextEncoder();
export const decoder = new TextDecoder();

export function bytes(value: string): Uint8Array {
  return encoder.encode(value);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
  readonly settled: boolean;
}

export function deferred<T>(): Deferred<T> {
  let resolveFn!: (value: T) => void;
  let rejectFn!: (error: unknown) => void;
  let isSettled = false;
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = (value: T) => {
      isSettled = true;
      resolve(value);
    };
    rejectFn = (error: unknown) => {
      isSettled = true;
      reject(error);
    };
  });
  return {
    promise,
    resolve: resolveFn,
    reject: rejectFn,
    get settled() {
      return isSettled;
    },
  };
}

/** A one-shot source that records how many chunks were pulled. */
export interface SourceProbe {
  readonly chunks: readonly string[];
  readonly pulled: () => number;
  readonly read: (signal: AbortSignal) => AsyncIterable<Uint8Array>;
  readonly text: () => string;
}

export function createSource(chunks: readonly string[]): SourceProbe {
  let pulled = 0;
  return {
    chunks,
    pulled: () => pulled,
    text: () => chunks.join(''),
    read: () =>
      (async function* () {
        for (const chunk of chunks) {
          pulled += 1;
          yield bytes(chunk);
        }
      })(),
  };
}

// ---------------------------------------------------------------------------
// Primary adapter
// ---------------------------------------------------------------------------

export interface PrimaryOptions {
  status?: number;
  openDelayMs?: number;
  writeDelayMs?: number;
  /** Every write waits for this gate once (then it stays resolved). */
  writeGate?: Deferred<void>;
  responseDelayMs?: number;
  /** The response promise waits for this gate after the body ended. */
  responseGate?: Deferred<void>;
  /** Fail on the 1-based Nth write. */
  failOnWrite?: number;
  /** The exchange promise never settles (used for cancellation tests). */
  neverOpens?: boolean;
}

export interface PrimaryRecord {
  readonly chunks: Uint8Array[];
  readonly texts: string[];
  writeCount: number;
  endCalled: boolean;
  closeCalled: boolean;
  readonly signals: AbortSignal[];
  responseResolvedAt: number | null;
  readonly startedAt: number;
}

export interface PrimaryProbe {
  readonly adapter: PrimaryAdapter;
  readonly record: PrimaryRecord;
  readonly response: PrimaryResponse;
  readonly text: () => string;
  readonly elapsedToResponse: () => number | null;
}

export function createPrimary(options: PrimaryOptions = {}): PrimaryProbe {
  const record: PrimaryRecord = {
    chunks: [],
    texts: [],
    writeCount: 0,
    endCalled: false,
    closeCalled: false,
    signals: [],
    responseResolvedAt: null,
    startedAt: Date.now(),
  };
  const response: PrimaryResponse = {
    status: options.status ?? 200,
    headers: { 'x-primary': 'yes' },
  };

  const adapter: PrimaryAdapter = {
    async send(_request: PrimaryRequest, signal: AbortSignal): Promise<PrimaryExchange> {
      record.signals.push(signal);
      if (options.neverOpens) {
        return new Promise<PrimaryExchange>(() => {
          // Never settles: the caller is expected to cancel.
        });
      }
      if (options.openDelayMs) await sleep(options.openDelayMs);

      let resolveResponse!: (value: PrimaryResponse) => void;
      const responsePromise = new Promise<PrimaryResponse>((resolve) => {
        resolveResponse = resolve;
      });
      let responseSettled = false;
      const settleResponse = () => {
        if (responseSettled) return;
        responseSettled = true;
        if (record.responseResolvedAt === null) record.responseResolvedAt = Date.now();
        resolveResponse(response);
      };

      return {
        async write(chunk: Uint8Array): Promise<void> {
          record.writeCount += 1;
          if (options.failOnWrite === record.writeCount) {
            throw new Error(`primary write ${record.writeCount} failed`);
          }
          record.chunks.push(Uint8Array.from(chunk));
          record.texts.push(decoder.decode(chunk));
          if (options.writeGate && !options.writeGate.settled) {
            await options.writeGate.promise;
          }
          if (options.writeDelayMs) await sleep(options.writeDelayMs);
        },
        end(): void {
          record.endCalled = true;
          if (options.responseGate) {
            void options.responseGate.promise.then(() => {
              if (options.responseDelayMs) setTimeout(settleResponse, options.responseDelayMs);
              else settleResponse();
            });
          } else if (options.responseDelayMs) {
            setTimeout(settleResponse, options.responseDelayMs);
          } else {
            settleResponse();
          }
        },
        response: responsePromise,
        close(): void {
          record.closeCalled = true;
        },
      };
    },
  };

  return {
    adapter,
    record,
    response,
    text: () => record.texts.join(''),
    elapsedToResponse: () =>
      record.responseResolvedAt === null ? null : record.responseResolvedAt - record.startedAt,
  };
}

// ---------------------------------------------------------------------------
// Mirror adapter
// ---------------------------------------------------------------------------

export type MirrorExitMode = 'exited' | 'body' | 'none';

export interface MirrorOptions {
  status?: number;
  prepareDelayMs?: number;
  /** send() waits for this before resolving the response. */
  prepareGate?: Deferred<void>;
  /** send() rejects with this value. */
  prepareError?: unknown;
  /** Delay between pulling input chunks. */
  consumeDelayMs?: number;
  /** Input pulling waits for this gate before the first chunk. */
  consumeGate?: Deferred<void>;
  exitMode?: MirrorExitMode;
  exitDelayMs?: number;
  /** Exit is not reported before this gate resolves. */
  exitGate?: Deferred<void>;
  /** Report an early success and an immediate exit, before consuming input. */
  exitImmediately?: boolean;
  /**
   * 'exits' (default): aborting the request signal or calling close() lets the
   * adapter exit. 'ignores': only `exitGate` decides; used to prove that a
   * cancelled mirror keeps its concurrency slot until it really exits.
   */
  closeBehaviour?: 'exits' | 'ignores';
  /** Throw while consuming after this many bytes. */
  failAfterBytes?: number;
  /** close() throws after recording the call. */
  closeThrows?: boolean;
}

export interface MirrorRecord {
  sends: number;
  readonly requests: MirrorRequest[];
  readonly chunkTexts: string[];
  bytes: number;
  closeCount: number;
  aborts: number;
  inputEnded: boolean;
  exitAt: number | null;
  preparedAt: number | null;
  consumeError: unknown;
  readonly startedAt: number;
}

export interface MirrorProbe {
  readonly adapter: MirrorAdapter;
  readonly record: MirrorRecord;
  readonly text: () => string;
}

export function createMirror(options: MirrorOptions = {}): MirrorProbe {
  const record: MirrorRecord = {
    sends: 0,
    requests: [],
    chunkTexts: [],
    bytes: 0,
    closeCount: 0,
    aborts: 0,
    inputEnded: false,
    exitAt: null,
    preparedAt: null,
    consumeError: null,
    startedAt: 0,
  };
  const exitMode = options.exitMode ?? 'exited';

  const adapter: MirrorAdapter = {
    send(request: MirrorRequest): MirrorResponse | Promise<MirrorResponse> {
      record.sends += 1;
      record.requests.push(request);
      record.startedAt = Date.now();

      const stop = new AbortController();
      const stopSignal = new Promise<void>((resolve) => {
        stop.signal.addEventListener('abort', () => resolve(), { once: true });
      });

      request.signal.addEventListener(
        'abort',
        () => {
          record.aborts += 1;
          if (options.closeBehaviour !== 'ignores') stop.abort();
        },
        { once: true },
      );

      const close = (): void => {
        record.closeCount += 1;
        if (options.closeBehaviour !== 'ignores') stop.abort();
        if (options.closeThrows) throw new Error('mirror close failed');
      };

      const prepare = async (): Promise<void> => {
        if (options.prepareError !== undefined) throw options.prepareError;
        if (options.prepareGate) await options.prepareGate.promise;
        if (options.prepareDelayMs) await sleep(options.prepareDelayMs);
        record.preparedAt = Date.now();
      };

      const lifecycle = async (): Promise<void> => {
        await prepare();
        if (options.exitImmediately) {
          record.exitAt = Date.now();
          return;
        }
        if (options.consumeGate) {
          await Promise.race([options.consumeGate.promise, stopSignal]);
        }
        if (!stop.signal.aborted) {
          try {
            for await (const chunk of request.input) {
              if (stop.signal.aborted) break;
              if (
                options.failAfterBytes !== undefined &&
                record.bytes >= options.failAfterBytes
              ) {
                throw new Error('mirror consumer failed');
              }
              record.chunkTexts.push(decoder.decode(chunk));
              record.bytes += chunk.byteLength;
              if (options.consumeDelayMs) await sleep(options.consumeDelayMs);
            }
            record.inputEnded = true;
          } catch (error) {
            record.consumeError = error;
          }
        }
        if (options.exitGate) {
          await Promise.race([options.exitGate.promise, stopSignal]);
        }
        if (options.exitDelayMs) await sleep(options.exitDelayMs);
        record.exitAt = Date.now();
        if (record.consumeError && options.closeBehaviour === 'ignores') {
          throw record.consumeError;
        }
      };

      const rawExit = lifecycle();
      // Never let an exit failure surface as an unhandled rejection; consumers
      // observe it through the response below.
      rawExit.catch(() => undefined);

      const buildResponse = (): MirrorResponse => {
        const response: MirrorResponse = {
          status: options.status ?? 202,
          headers: { 'x-mirror': 'yes' },
          close,
        };
        if (exitMode === 'exited') {
          response.exited = rawExit;
        } else if (exitMode === 'body') {
          response.body = (async function* () {
            await rawExit;
          })();
        }
        return response;
      };

      const fastPath =
        !options.prepareGate &&
        options.prepareDelayMs === undefined &&
        options.prepareError === undefined;
      if (fastPath) {
        record.preparedAt = Date.now();
        // `lifecycle` re-runs prepare(); in the fast path it resolves instantly.
        return buildResponse();
      }
      return prepare().then(buildResponse);
    },
  };

  return {
    adapter,
    record,
    text: () => record.chunkTexts.join(''),
  };
}
