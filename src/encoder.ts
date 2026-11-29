import { Readable, pipeline } from 'node:stream';
import type { Duplex } from 'node:stream';
import zlib from 'node:zlib';
import { BodyAbortedError, InvalidResponseError, NotAcceptableError, toError } from './errors.ts';
import { ResponseHeaders, weakenEtag } from './headers.ts';
import {
  normalizePreferences,
  qualityFor,
  selectCoding,
  type AcceptEncodingInput,
  type ParsedPreferences,
} from './preferences.ts';

/** A single chunk of a response body. */
export type BodyChunk = Uint8Array | string;

/**
 * Anything the encoder can stream. Node `Readable`s are used directly; other
 * iterables are wrapped in a `Readable` with the configured high-water mark,
 * which is what bounds how far ahead the upstream may run.
 */
export type BodySource =
  | Readable
  | AsyncIterable<BodyChunk>
  | Iterable<BodyChunk>
  | Uint8Array
  | string
  | null
  | undefined;

export interface ResponseDescription {
  /** Only `200` and `206` are supported. */
  status: number;
  headers?: ResponseHeaders | ReadonlyArray<readonly [string, string]> | Record<string, string | number | readonly string[] | undefined> | null;
}

export interface CompressorContext {
  coding: string;
  highWaterMark: number;
}

/**
 * Hook used to build the transform that applies a content coding. The
 * default implementation is zlib with a flush after every chunk, which is
 * what makes the encoder stream incrementally instead of buffering.
 */
export type CompressorFactory = (coding: string, context: CompressorContext) => Duplex;

export interface EncoderOptions {
  /** Codings the gateway can produce, in preference order. Default: `['gzip', 'br']`. */
  codings?: readonly string[];
  /** Buffer cap for the source, decompressor and compressor streams. Default: 64 KiB. */
  highWaterMark?: number;
  gzipOptions?: zlib.ZlibOptions;
  brotliOptions?: zlib.BrotliOptions;
  /**
   * Opt in to streaming transcoding of a full `200` response that already
   * carries a `Content-Encoding` chain the client cannot consume as-is.
   *
   * When the client accepts the existing chain the bytes are still forwarded
   * untouched; only a chain that is not acceptable is decoded (in reverse
   * order) and re-encoded with the negotiated coding (or `identity`). `206`
   * responses and responses marked `Cache-Control: no-transform` are never
   * transcoded. Default: `false`.
   */
  transcode?: boolean;
  /** Aborts the response the same way {@link EncodedResponse.cancel} does. */
  signal?: AbortSignal;
  /** Advanced hook, mostly for tests and for gateways with custom dictionaries. */
  compressorFactory?: CompressorFactory;
}

export interface NegotiatedResponse {
  status: number;
  /** Headers to send, already carrying the merged `Vary` and, when the bytes change, the new length/validator rules. */
  headers: ResponseHeaders;
  /** Coding of the **output** representation. `identity` when bytes are unchanged. */
  coding: string;
  /** True only when this module applies a content coding. */
  compressed: boolean;
  /**
   * True when the existing coding chain is decoded and re-encoded. Implies
   * the bytes and their metadata change; `coding` is the new output coding.
   */
  transcoded: boolean;
  /** Codings that were already present on the response (empty for a plain response). */
  existingCodings: readonly string[];
}

/** A body stream that can be cancelled and whose final state is observable. */
export interface ResponseBody extends AsyncIterable<Uint8Array> {
  /**
   * Settles after the very last body byte (including the compressor trailer)
   * has been handed to the consumer. Rejects with the upstream/compressor
   * error, or with `BodyAbortedError` when the body was cancelled.
   */
  readonly completion: Promise<void>;
  /** Bytes handed to the consumer so far. `0` means nothing is on the wire yet. */
  readonly bytesEmitted: number;
  /** True once at least one body byte has been handed to the consumer. */
  readonly started: boolean;
  /** Stops the upstream and closes the compressor. Never throws. */
  cancel(reason?: unknown): Promise<void>;
}

export interface EncodedResponse {
  status: number;
  headers: ResponseHeaders;
  coding: string;
  compressed: boolean;
  /** True when the existing coding chain was decoded and re-encoded. */
  transcoded: boolean;
  body: ResponseBody;
  completion: Promise<void>;
  /** Bytes handed to the consumer so far; `0` means the wire is still clean. */
  readonly bytesEmitted: number;
  /** True once at least one body byte has been handed to the consumer. */
  readonly started: boolean;
  cancel(reason?: unknown): Promise<void>;
}

export interface EncodeRequest {
  /** Parsed `Accept-Encoding` preferences (or the raw header). */
  preferences: AcceptEncodingInput;
  response: ResponseDescription;
  body?: BodySource;
  options?: EncoderOptions;
}

export interface ResponseEncoder {
  (request: EncodeRequest): EncodedResponse;
  negotiate(request: Pick<EncodeRequest, 'preferences' | 'response' | 'options'> & { body?: BodySource }): NegotiatedResponse;
}

const DEFAULT_CODINGS: readonly string[] = ['gzip', 'br'];
const DEFAULT_HIGH_WATER_MARK = 64 * 1024;
const SUPPORTED_CODINGS = new Set(['gzip', 'br']);

interface ResolvedOptions {
  codings: string[];
  highWaterMark: number;
  gzipOptions: zlib.ZlibOptions;
  brotliOptions: zlib.BrotliOptions;
  compressorFactory: CompressorFactory | undefined;
  transcode: boolean;
  signal: AbortSignal | undefined;
}

interface PlanInput {
  prefs: ParsedPreferences;
  response: ResponseDescription;
  options: ResolvedOptions;
  hasBody: boolean;
}

/**
 * Negotiate only, without touching the body. Throws {@link NotAcceptableError}
 * when the representation cannot satisfy the request; the error carries the
 * headers (including `Vary`) to use for the 406 response.
 *
 * This assumes a body will be supplied. Use `encodeResponse(..., body: null)`
 * when the response is known to have no body.
 */
export function negotiateResponse(
  preferences: AcceptEncodingInput,
  response: ResponseDescription,
  options: EncoderOptions = {},
): NegotiatedResponse {
  return buildPlan({
    prefs: normalizePreferences(preferences),
    response,
    options: resolveOptions(options),
    hasBody: true,
  });
}

/**
 * Encode a response body according to the request's encoding preferences.
 *
 * Negotiation is eager: a 406 is thrown (and no body byte is read) before the
 * returned object exists. Everything else is lazy — the upstream is not read
 * until the caller starts iterating `body`.
 */
export function encodeResponse(request: EncodeRequest): EncodedResponse {
  if (request === null || typeof request !== 'object' || request.response === undefined) {
    throw new TypeError('encodeResponse expects { preferences, response, body }');
  }
  const options = resolveOptions(request.options ?? {});
  if (options.signal?.aborted === true) {
    // Refuse to start a response the caller has already given up on. Doing so
    // lazily would read the upstream for nothing.
    throw new BodyAbortedError('response body was aborted by the caller');
  }
  const prefs = normalizePreferences(request.preferences);
  const hasBody = request.body !== null && request.body !== undefined;
  const plan = buildPlan({ prefs, response: request.response, options, hasBody });

  const source = toNodeReadable(request.body, options.highWaterMark);
  const coding = plan.compressed ? plan.coding : 'identity';
  const body =
    plan.transcoded
      ? new TranscodedBodyStream(source, plan.existingCodings, plan.coding, options)
      : new EncodedBodyStream(source, coding, options);
  if (options.signal !== undefined) body.attachSignal(options.signal);

  return {
    status: plan.status,
    headers: plan.headers,
    coding: plan.coding,
    compressed: plan.compressed,
    transcoded: plan.transcoded,
    body,
    completion: body.completion,
    get bytesEmitted() {
      return body.bytesEmitted;
    },
    get started() {
      return body.started;
    },
    cancel: (reason?: unknown) => body.cancel(reason),
  };
}

/** Builds a reusable encoder with shared gateway configuration. */
export function createResponseEncoder(defaults: EncoderOptions = {}): ResponseEncoder {
  const encode = (request: EncodeRequest): EncodedResponse =>
    encodeResponse({
      ...request,
      options: mergeOptions(defaults, request.options),
    });
  const negotiate = (request: Parameters<ResponseEncoder['negotiate']>[0]): NegotiatedResponse => {
    const options = mergeOptions(defaults, request.options);
    return buildPlan({
      prefs: normalizePreferences(request.preferences),
      response: request.response,
      options: resolveOptions(options),
      // Preview semantics: unless the caller explicitly says "no body", assume
      // the response will have one. This matches `negotiateResponse`.
      hasBody: request.body !== null,
    });
  };
  return Object.assign(encode, { negotiate }) as ResponseEncoder;
}

function mergeOptions(
  a: EncoderOptions | undefined,
  b: EncoderOptions | undefined,
): EncoderOptions {
  return { ...(a ?? {}), ...(b ?? {}) };
}

function buildPlan(input: PlanInput): NegotiatedResponse {
  const { prefs, response, options, hasBody } = input;
  validateStatus(response);
  const headers = ResponseHeaders.from(response.headers ?? undefined);
  headers.mergeVary('Accept-Encoding');

  const existingCodings = headers.getList('Content-Encoding').map((coding) => coding.toLowerCase());

  // A range response or a response that already carries a coding is forwarded
  // untouched. We may only do that when the client accepts the coding that is
  // actually applied to the representation.
  if (response.status === 206 || existingCodings.length > 0) {
    const representation = existingCodings.length > 0 ? existingCodings : ['identity'];
    const unacceptable = representation.find((coding) => qualityFor(prefs, coding) <= 0);
    if (unacceptable !== undefined) {
      return transcodeOrReject({ prefs, response, options, headers, existingCodings, hasBody, coding: unacceptable });
    }
    return {
      status: response.status,
      headers,
      coding: representation.join(', '),
      compressed: false,
      transcoded: false,
      existingCodings,
    };
  }

  // A response with no body can only ever be the identity representation.
  if (!hasBody) {
    if (qualityFor(prefs, 'identity') <= 0) {
      throw notAcceptable(response.status, 'identity', prefs, headers, options);
    }
    return {
      status: response.status,
      headers,
      coding: 'identity',
      compressed: false,
      transcoded: false,
      existingCodings,
    };
  }

  const choice = selectCoding(prefs, options.codings);
  if (choice === undefined) {
    throw notAcceptable(response.status, 'identity', prefs, headers, options);
  }
  if (choice.coding === 'identity') {
    return {
      status: response.status,
      headers,
      coding: 'identity',
      compressed: false,
      transcoded: false,
      existingCodings,
    };
  }

  // The bytes change, so metadata that describes the bytes must change too.
  headers.set('Content-Encoding', choice.coding);
  headers.delete('Content-Length');
  headers.transformValues('ETag', weakenEtag);
  return {
    status: response.status,
    headers,
    coding: choice.coding,
    compressed: true,
    transcoded: false,
    existingCodings,
  };
}

/**
 * Decide what to do with an existing representation the client cannot accept.
 *
 * Only a full `200` response can be transcoded, only when the caller opted in,
 * and never when `Cache-Control: no-transform` forbids it. A `206` is a range
 * of some larger representation: decoding and re-encoding it on its own would
 * produce bytes that do not correspond to the range. Everything else keeps the
 * historical behaviour — a 406 before any byte is read.
 */
function transcodeOrReject(input: {
  prefs: ParsedPreferences;
  response: ResponseDescription;
  options: ResolvedOptions;
  headers: ResponseHeaders;
  existingCodings: readonly string[];
  hasBody: boolean;
  /** The first coding of the representation that the client rejected. */
  coding: string;
}): NegotiatedResponse {
  const { prefs, response, options, headers, existingCodings, hasBody, coding } = input;
  if (
    options.transcode !== true ||
    response.status !== 200 ||
    existingCodings.length === 0 ||
    !hasBody ||
    isNoTransform(headers)
  ) {
    throw notAcceptable(response.status, coding, prefs, headers, options);
  }

  // Deciding this lazily would commit the headers and then fail mid-stream
  // with no way to fall back to the 406 this case deserves.
  for (const existing of existingCodings) {
    if (existing !== 'identity' && !SUPPORTED_CODINGS.has(existing)) {
      throw notAcceptable(response.status, coding, prefs, headers, options);
    }
  }

  const choice = selectCoding(prefs, options.codings);
  if (choice === undefined) {
    // Nothing at all is acceptable; re-encoding would be pointless.
    throw notAcceptable(response.status, coding, prefs, headers, options);
  }

  const outputCoding = choice.coding;
  if (outputCoding === 'identity') {
    headers.delete('Content-Encoding');
  } else {
    headers.set('Content-Encoding', outputCoding);
  }
  // The byte length of the old representation describes bytes that no longer
  // exist. Re-encoding (or even decoding) changes them, so it must go.
  headers.delete('Content-Length');
  // A strong validator no longer matches the transformed bytes. A weak one
  // already promised only semantic equivalence, which transcoding preserves.
  headers.transformValues('ETag', weakenEtag);

  return {
    status: response.status,
    headers,
    coding: outputCoding,
    compressed: outputCoding !== 'identity',
    transcoded: true,
    existingCodings,
  };
}

/**
 * True when the response forbids transformations. `no-transform` is a
 * directive of `Cache-Control`; a bare token (no `=`) or a directive list may
 * be spread over several header lines.
 */
function isNoTransform(headers: ResponseHeaders): boolean {
  for (const value of headers.values('cache-control')) {
    for (const directive of value.split(',')) {
      const name = directive.split('=')[0]!.trim().toLowerCase();
      if (name === 'no-transform') return true;
    }
  }
  return false;
}

function notAcceptable(
  status: number,
  coding: string,
  prefs: ParsedPreferences,
  headers: ResponseHeaders,
  options: ResolvedOptions,
): NotAcceptableError {
  // The 406 is a different response than the one we could not produce: it has
  // no body of its own here, so metadata describing the rejected
  // representation must not leak into it. `Vary` is kept intentionally — it
  // already describes the negotiation.
  for (const name of ['Content-Length', 'Content-Encoding', 'ETag', 'Last-Modified', 'Content-Range']) {
    headers.delete(name);
  }
  const offered = describeOffered(prefs, options);
  const message = coding === 'identity'
    ? `no acceptable content coding for this ${status} response; offered: ${offered}`
    : `response uses content coding "${coding}", which the request rejected; offered: ${offered}`;
  return new NotAcceptableError(message, headers);
}

function describeOffered(prefs: ParsedPreferences, options: ResolvedOptions): string {
  const parts: string[] = [];
  for (const coding of options.codings) {
    parts.push(`${coding}=${formatQ(qualityFor(prefs, coding))}`);
  }
  parts.push(`identity=${formatQ(qualityFor(prefs, 'identity'))}`);
  return parts.join(', ');
}

function formatQ(q: number): string {
  return Number.isInteger(q) ? String(q) : String(Number(q.toFixed(3)));
}

function validateStatus(response: ResponseDescription): void {
  if (response === null || typeof response !== 'object') {
    throw new InvalidResponseError('response description must be an object with a status');
  }
  if (response.status !== 200 && response.status !== 206) {
    throw new InvalidResponseError(
      `unsupported status ${String(response.status)}: only 200 and 206 responses can be encoded`,
    );
  }
}

function resolveOptions(options: EncoderOptions): ResolvedOptions {
  const rawCodings = options.codings ?? DEFAULT_CODINGS;
  if (!Array.isArray(rawCodings)) {
    throw new TypeError('options.codings must be an array of coding names');
  }
  const codings: string[] = [];
  for (const raw of rawCodings) {
    const coding = String(raw).trim().toLowerCase();
    if (coding.length === 0 || coding === 'identity') continue;
    if (!SUPPORTED_CODINGS.has(coding)) {
      throw new TypeError(`unsupported content coding in configuration: ${String(raw)}`);
    }
    if (!codings.includes(coding)) codings.push(coding);
  }

  const hwm = options.highWaterMark ?? DEFAULT_HIGH_WATER_MARK;
  if (!Number.isInteger(hwm) || hwm <= 0) {
    throw new TypeError(`options.highWaterMark must be a positive integer, got ${String(options.highWaterMark)}`);
  }

  const transcode = options.transcode ?? false;
  if (typeof transcode !== 'boolean') {
    throw new TypeError(`options.transcode must be a boolean, got ${typeof transcode}`);
  }

  return {
    codings,
    highWaterMark: hwm,
    gzipOptions: options.gzipOptions ?? {},
    brotliOptions: options.brotliOptions ?? {},
    compressorFactory: options.compressorFactory,
    transcode,
    signal: options.signal,
  };
}

function toNodeReadable(source: BodySource, highWaterMark: number): Readable | null {
  if (source === null || source === undefined) return null;
  if (isNodeReadable(source)) return source;
  if (typeof source === 'string' || source instanceof Uint8Array) {
    return Readable.from([source], { objectMode: false, highWaterMark });
  }
  if (isAsyncIterable(source) || isIterable(source)) {
    return Readable.from(source as AsyncIterable<BodyChunk>, { objectMode: false, highWaterMark });
  }
  throw new InvalidResponseError(
    'body must be a Readable, an (async) iterable of bytes, a string, a Uint8Array, or null',
  );
}

function isNodeReadable(value: unknown): value is Readable {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Readable).pipe === 'function' &&
    typeof (value as Readable).read === 'function' &&
    typeof (value as Readable).on === 'function'
  );
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return typeof value === 'object' && value !== null && typeof (value as AsyncIterable<unknown>)[Symbol.asyncIterator] === 'function';
}

function isIterable(value: unknown): value is Iterable<unknown> {
  return typeof value === 'object' && value !== null && typeof (value as Iterable<unknown>)[Symbol.iterator] === 'function';
}

function toBuffer(chunk: unknown): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (typeof chunk === 'string') return Buffer.from(chunk);
  if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  if (chunk instanceof ArrayBuffer) return Buffer.from(chunk);
  throw new InvalidResponseError(
    `body chunks must be Buffers, Uint8Arrays or strings; received ${typeof chunk}`,
  );
}

/**
 * Shared lifecycle for the body streams: one-shot iteration, cancellation,
 * signal wiring, byte accounting and an honest `completion`.
 *
 * Subclasses provide the actual bytes through {@link run}. The base class
 * guarantees that:
 *  - `completion` resolves only after {@link run} has finished and every
 *    registered stream (compressor trailer included) has been drained;
 *  - any error, or a consumer that stops early, rejects `completion`;
 *  - teardown destroys every stream this body created, so a paused client
 *    stops the upstream.
 */
abstract class BodyStreamBase implements ResponseBody {
  protected readonly source: Readable | null;
  protected readonly options: ResolvedOptions;
  readonly #completion: Promise<void>;
  #resolveCompletion!: () => void;
  #rejectCompletion!: (error: Error) => void;
  #settled = false;
  #cancelled = false;
  #started = false;
  #bytesEmitted = 0;
  #streams: Duplex[] = [];
  #iterator: AsyncGenerator<Uint8Array> | null = null;
  #abortReason: Error | null = null;
  #signal: AbortSignal | null = null;
  #onAbort: (() => void) | null = null;

  constructor(source: Readable | null, options: ResolvedOptions) {
    this.source = source;
    this.options = options;
    this.#completion = new Promise<void>((resolve, reject) => {
      this.#resolveCompletion = resolve;
      this.#rejectCompletion = reject;
    });
    // Callers that only inspect the headers must not trigger an unhandled
    // rejection for a body they never consumed.
    this.#completion.catch(() => {});
  }

  get completion(): Promise<void> {
    return this.#completion;
  }

  get started(): boolean {
    return this.#started;
  }

  get bytesEmitted(): number {
    return this.#bytesEmitted;
  }

  protected get cancelled(): boolean {
    return this.#cancelled;
  }

  protected get abortReason(): Error {
    return this.#abortReason ?? new BodyAbortedError();
  }

  protected get highWaterMark(): number {
    return this.options.highWaterMark;
  }

  /** Produces the body bytes. Errors thrown here abort the response. */
  protected abstract run(): AsyncGenerator<Uint8Array>;

  [Symbol.asyncIterator](): AsyncGenerator<Uint8Array> {
    if (this.#iterator === null) {
      this.#iterator = this.#drive();
    }
    return this.#iterator;
  }

  /** Wire an {@link AbortSignal} to {@link cancel}; ignores the signal's reason. */
  attachSignal(signal: AbortSignal): void {
    if (this.#signal !== null) return;
    this.#signal = signal;
    const onAbort = (): void => {
      void this.cancel(new BodyAbortedError('response body was aborted by the caller'));
    };
    this.#onAbort = onAbort;
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  async cancel(reason?: unknown): Promise<void> {
    if (!this.#cancelled) {
      this.#cancelled = true;
      this.#abortReason = reason instanceof Error ? reason : new BodyAbortedError();
      this.#detachSignal();
    }
    this.teardown();
    this.fail(this.abortReason);
  }

  protected succeed(): void {
    if (this.#settled) return;
    this.#settled = true;
    this.#resolveCompletion();
  }

  protected fail(error: Error): void {
    if (this.#settled) return;
    this.#settled = true;
    this.#rejectCompletion(error);
  }

  /** Records a chunk right before it is yielded to the consumer. */
  protected track(bytes: Buffer): Buffer {
    this.#started = true;
    this.#bytesEmitted += bytes.length;
    return bytes;
  }

  /** Registers a stream whose bytes belong to this response only. */
  protected register<T extends Duplex>(stream: T): T {
    this.#streams.push(stream);
    // Pipeline installs its own error handling; this listener only prevents an
    // uncaught 'error' if one arrives after the pipeline has detached.
    stream.on('error', () => {});
    return stream;
  }

  protected teardown(): void {
    this.#detachSignal();
    for (const stream of this.#streams) {
      if (!stream.destroyed) stream.destroy();
    }
    const source = this.source;
    if (source !== null && !source.destroyed) source.destroy();
  }

  async *#drive(): AsyncGenerator<Uint8Array> {
    if (this.#cancelled) {
      this.fail(this.abortReason);
      throw this.abortReason;
    }
    this.#started = true;
    try {
      yield* this.run();
      if (this.#cancelled) throw this.abortReason;
      this.succeed();
    } catch (error) {
      this.fail(this.#cancelled ? this.abortReason : toError(error));
      throw this.#cancelled ? this.abortReason : toError(error);
    } finally {
      this.teardown();
      if (!this.#settled) {
        this.fail(
          this.#cancelled
            ? this.abortReason
            : new BodyAbortedError('response body was not fully consumed'),
        );
      }
    }
  }

  #detachSignal(): void {
    if (this.#signal !== null && this.#onAbort !== null) {
      this.#signal.removeEventListener('abort', this.#onAbort);
    }
    this.#signal = null;
    this.#onAbort = null;
  }
}

/**
 * The regular encoder body stream.
 *
 *  - `identity`: chunks are forwarded one at a time as the consumer asks for
 *    them, so the upstream is read at the consumer's pace.
 *  - `gzip`/`br`: a bounded `pipeline(source, compressor)` supplies the
 *    compressor, and the consumer reads the compressor's output. Backpressure
 *    propagates all the way to the source; the compressor is flushed after
 *    every chunk so the first bytes are available without ending the body.
 */
class EncodedBodyStream extends BodyStreamBase {
  readonly #coding: string;

  constructor(source: Readable | null, coding: string, options: ResolvedOptions) {
    super(source, options);
    this.#coding = coding;
  }

  protected async *run(): AsyncGenerator<Uint8Array> {
    if (this.#coding === 'identity') {
      const source = this.source;
      if (source !== null) {
        for await (const chunk of source) {
          if (this.cancelled) throw this.abortReason;
          const bytes = toBuffer(chunk);
          if (bytes.length > 0) yield this.track(bytes);
        }
      }
      return;
    }

    const compressor = this.register(createCompressor(this.#coding, this.options));
    const source = this.source ?? Readable.from([], { objectMode: false });
    const piped = new Promise<void>((resolve, reject) => {
      pipeline(source, compressor, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
    piped.catch(() => {});

    for await (const chunk of compressor) {
      if (this.cancelled) throw this.abortReason;
      const bytes = toBuffer(chunk);
      if (bytes.length > 0) yield this.track(bytes);
    }
    // The readable side is drained, but the success terminal state must wait
    // for the compressor to have written its trailer.
    await piped;
  }
}

/**
 * Streams an existing coding chain through its decoders (in reverse order,
 * since the last-applied coding must be peeled off first) and then through the
 * negotiated output coding. Every stream is created per response, so no bytes
 * from another response can ever appear in this one.
 *
 * Failure semantics match the encoder: once a byte has been yielded, a
 * truncated upstream or broken decoder aborts the response instead of ending
 * it. The output compressor is destroyed rather than flushed in that case, so
 * the already-sent bytes never form a decodable, "complete-looking" stream.
 */
class TranscodedBodyStream extends BodyStreamBase {
  readonly #inputCodings: readonly string[];
  readonly #outputCoding: string;

  constructor(
    source: Readable | null,
    inputCodings: readonly string[],
    outputCoding: string,
    options: ResolvedOptions,
  ) {
    super(source, options);
    this.#inputCodings = inputCodings;
    this.#outputCoding = outputCoding;
  }

  protected async *run(): AsyncGenerator<Uint8Array> {
    const stages: Duplex[] = [];
    // `Content-Encoding: gzip, br` means gzip was applied first and br on top.
    // Decoding therefore peels the codings off in reverse order. `identity`
    // in the chain is a no-op, not a stream stage.
    for (const coding of [...this.#inputCodings].reverse()) {
      if (coding === 'identity') continue;
      stages.push(this.register(createDecompressor(coding, this.options)));
    }
    if (this.#outputCoding !== 'identity') {
      stages.push(this.register(createCompressor(this.#outputCoding, this.options)));
    }

    // `transcodeOrReject` only routes here when the chain has at least one
    // non-identity coding, so there is always at least one stage and the
    // variadic `pipeline` shape (source + transform(s) + callback) holds. The
    // published overloads cannot prove that from a spread array.
    const sink = stages[stages.length - 1]!;
    const source = this.source ?? Readable.from([], { objectMode: false });
    const piped = new Promise<void>((resolve, reject) => {
      (pipeline as unknown as (...streams: unknown[]) => void)(source, ...stages, (error: Error | null) => {
        if (error) reject(error);
        else resolve();
      });
    });
    piped.catch(() => {});

    for await (const chunk of sink) {
      if (this.cancelled) throw this.abortReason;
      const bytes = toBuffer(chunk);
      if (bytes.length > 0) yield this.track(bytes);
    }
    // As with fresh compression, success is only reported once the final
    // stage (and therefore any encoder trailer) has finished.
    await piped;
  }
}

function createDecompressor(coding: string, options: ResolvedOptions): Duplex {
  const hwm = options.highWaterMark;
  if (coding === 'gzip') {
    return zlib.createGunzip({
      readableHighWaterMark: hwm,
      writableHighWaterMark: hwm,
    } as zlib.ZlibOptions);
  }
  if (coding === 'br') {
    return zlib.createBrotliDecompress({
      readableHighWaterMark: hwm,
      writableHighWaterMark: hwm,
    } as zlib.BrotliOptions);
  }
  throw new InvalidResponseError(`no decompressor for content coding "${coding}"`);
}

function createCompressor(coding: string, options: ResolvedOptions): Duplex {
  if (options.compressorFactory !== undefined) {
    return options.compressorFactory(coding, { coding, highWaterMark: options.highWaterMark });
  }
  const hwm = options.highWaterMark;
  // `readableHighWaterMark`/`writableHighWaterMark` are accepted by zlib at
  // runtime (they are honoured by the underlying Duplex) but are absent from
  // the published `ZlibOptions`/`BrotliOptions` types.
  if (coding === 'gzip') {
    return zlib.createGzip({
      ...options.gzipOptions,
      flush: zlib.constants.Z_SYNC_FLUSH,
      readableHighWaterMark: hwm,
      writableHighWaterMark: hwm,
    } as zlib.ZlibOptions);
  }
  if (coding === 'br') {
    const brotli = options.brotliOptions;
    return zlib.createBrotliCompress({
      ...brotli,
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: 4,
        ...(brotli.params ?? {}),
      },
      flush: zlib.constants.BROTLI_OPERATION_FLUSH,
      readableHighWaterMark: hwm,
      writableHighWaterMark: hwm,
    } as zlib.BrotliOptions);
  }
  throw new InvalidResponseError(`no compressor for content coding "${coding}"`);
}
