/**
 * Batch framing: encode tokens into a self-describing frame, decode frames
 * (including chunk-split input) back into tokens.
 *
 * ## Frame layout (MSB-first)
 *
 * ```
 * field                     bits
 * ------------------------  ----
 * magic "RMC1" = 0x524D4331   32
 * version = 1                  8
 * max code length L (1..8)     8
 * symbol count n (1..32)       8
 *   per entry, in table order:
 *     method id (0 = escape)  32
 *     flags (bit0 = escape)    8
 *     codeword length (1..L)   4
 * token count                 32
 * payload bit length          32
 * payload bits              variable
 * zero padding to byte     0..7
 * ```
 *
 * The receiver validates the code-length set (range, Kraft equality, and —
 * after canonical assignment — the prefix condition) before it looks at the
 * payload. Unknown methods are encoded as the escape codeword followed by the
 * unknown method's full 32-bit identifier, so they are reproduced exactly and
 * can never be mistaken for a known method.
 */

import { ChunkBitReader, BitWriter } from "./bits.ts";
import {
  buildCanonicalTable,
  buildDecoderTrie,
  ESCAPE_KEY,
  type CodeTableEntry,
} from "./canonical.ts";
import type { Codebook } from "./codebook.ts";
import { CodecError, fail, type CodecErrorCode } from "./errors.ts";
import type { WeightedSymbol } from "./lengths.ts";

const MAGIC = 0x524d4331; // "RMC1"
const VERSION = 1;

/** A stream token: a method occurrence, known or not. */
export interface StreamToken {
  methodId: number;
}

export interface EncodeBatchOptions {
  /**
   * When true, every token is forced through escape + 32-bit id even if the
   * method is known. Useful for exercising escape handling and for privacy
   * modes. Default: false (known ids use their codeword).
   */
  forceEscape?: boolean;
}

export interface EncodedBatch {
  bytes: Uint8Array;
  payloadBitLength: number;
  tokenCount: number;
  /** Known / unknown split actually encoded. */
  knownTokenCount: number;
  unknownTokenCount: number;
}

function checkMethodId(id: number, position: number): void {
  if (!Number.isInteger(id) || id < 0 || id > 0xffffffff) {
    throw new CodecError(
      "INVALID_METHOD_ID",
      position,
      `method id must be an unsigned 32-bit integer, got ${String(id)}`,
    );
  }
}

/** Encode one token into `writer` (used internally and by streaming helpers). */
export function encodeToken(
  codebook: Codebook,
  token: StreamToken,
  writer: BitWriter,
  options: EncodeBatchOptions = {},
): "known" | "escape" {
  checkMethodId(token.methodId, writer.bitLength);
  const known =
    options.forceEscape === true ? undefined : codebook.table.byKey.get(token.methodId);
  if (known !== undefined) {
    writer.writeBits(known.code, known.length);
    return "known";
  }
  const escape = codebook.table.byKey.get(ESCAPE_KEY);
  if (escape === undefined) {
    throw new CodecError("INVALID_ARGUMENT", writer.bitLength, "codebook has no escape symbol");
  }
  writer.writeBits(escape.code, escape.length);
  writer.writeBits(token.methodId, 32);
  return "escape";
}

/** Payload bit count for a token list, framing excluded. */
export function estimatePayloadBits(
  codebook: Codebook,
  tokens: readonly StreamToken[],
  options: EncodeBatchOptions = {},
): number {
  let bits = 0;
  for (const token of tokens) {
    checkMethodId(token.methodId, 0);
    const known =
      options.forceEscape === true ? undefined : codebook.table.byKey.get(token.methodId);
    bits += known !== undefined ? known.length : escapeLength(codebook) + 32;
  }
  return bits;
}

function escapeLength(codebook: Codebook): number {
  const escape = codebook.table.byKey.get(ESCAPE_KEY);
  if (escape === undefined) {
    throw new CodecError("INVALID_ARGUMENT", 0, "codebook has no escape symbol");
  }
  return escape.length;
}

/** Encode a complete frame. */
export function encodeBatch(
  codebook: Codebook,
  tokens: readonly StreamToken[],
  options: EncodeBatchOptions = {},
): EncodedBatch {
  const header = new BitWriter();
  header.writeBits(MAGIC, 32);
  header.writeBits(VERSION, 8);
  header.writeBits(codebook.maxCodeLength, 8);
  header.writeBits(codebook.symbols.length, 8);
  for (const entry of codebook.table.entries) {
    header.writeBits(entry.isEscape ? 0 : entry.methodId, 32);
    header.writeBits(entry.isEscape ? 1 : 0, 8);
    header.writeBits(entry.length, 4);
  }

  const payload = new BitWriter();
  let knownTokenCount = 0;
  let unknownTokenCount = 0;
  for (const token of tokens) {
    const kind = encodeToken(codebook, token, payload, options);
    if (kind === "known") knownTokenCount += 1;
    else unknownTokenCount += 1;
  }

  header.writeBits(tokens.length, 32);
  header.writeBits(payload.bitLength, 32);
  header.writeRawBits(payload.toBytes(), payload.bitLength);

  return {
    bytes: header.toBytes(),
    payloadBitLength: payload.bitLength,
    tokenCount: tokens.length,
    knownTokenCount,
    unknownTokenCount,
  };
}

// ---------------------------------------------------------------------------
// Decoding
// ---------------------------------------------------------------------------

export interface DecodedBatch {
  /** Rebuilt table (canonical codes from the transmitted ids and lengths). */
  table: ReturnType<typeof buildCanonicalTable>;
  trie: ReturnType<typeof buildDecoderTrie>;
  maxCodeLength: number;
  /** Decoded method ids, in stream order. */
  methodIds: number[];
  /** Which decoded ids came via escape (not present in the table). */
  unknownMask: boolean[];
  knownTokenCount: number;
  unknownTokenCount: number;
  payloadBitLength: number;
  /** Absolute bit position where the payload began. */
  payloadStart: number;
  /** Absolute bit position one past the final padding bit of the frame. */
  frameEnd: number;
}

export interface DecodeOptions {
  /**
   * When provided, the decoded table must match this codebook exactly
   * (same symbol set, lengths and codewords), otherwise
   * `CODE_LENGTH_SET_MISMATCH` is raised.
   */
  expectedCodebook?: Codebook;
  /** If true (default), require the frame to end exactly at end of input. */
  requireFrameEnd?: boolean;
}

/**
 * One symbol entry as carried in a frame header: 32-bit method id (0 for the
 * escape entry), an escape flag, and the codeword length.
 */
export interface HeaderEntry {
  methodId: number;
  isEscape: boolean;
  length: number;
}

interface Header {
  maxCodeLength: number;
  entries: HeaderEntry[];
  tokenCount: number;
  payloadBitLength: number;
  /** Absolute bit position of the first payload bit. */
  payloadStart: number;
  /** Absolute bit position of the code-length set (start of the entry list). */
  entriesStart: number;
}

function readHeader(reader: ChunkBitReader): Header {
  const magicPosition = reader.position;
  const magic = reader.readBits(32, "TRUNCATED_HEADER", "magic");
  if (magic !== MAGIC) {
    fail("BAD_MAGIC", magicPosition, `expected magic 0x${MAGIC.toString(16)}, got 0x${magic.toString(16)}`);
  }

  const versionPosition = reader.position;
  const version = reader.readBits(8, "TRUNCATED_HEADER", "version");
  if (version !== VERSION) {
    fail("BAD_VERSION", versionPosition, `unsupported version ${version}`);
  }

  const lengthPosition = reader.position;
  const maxCodeLength = reader.readBits(8, "TRUNCATED_HEADER", "max code length");
  if (maxCodeLength < 1 || maxCodeLength > 8) {
    fail("INVALID_CODE_LENGTH", lengthPosition, `max code length must be in [1, 8], got ${maxCodeLength}`);
  }

  const countPosition = reader.position;
  const symbolCount = reader.readBits(8, "TRUNCATED_HEADER", "symbol count");
  if (symbolCount < 1 || symbolCount > 32) {
    fail("BAD_SYMBOL_COUNT", countPosition, `symbol count must be in [1, 32], got ${symbolCount}`);
  }

  const entriesStart = reader.position;
  const entries: HeaderEntry[] = [];
  const seen = new Set<number>();
  let escapeCount = 0;
  for (let i = 0; i < symbolCount; i++) {
    const idPosition = reader.position;
    const methodId = reader.readBits(32, "TRUNCATED_HEADER", `symbol ${i} method id`);
    const flagsPosition = reader.position;
    const flags = reader.readBits(8, "TRUNCATED_HEADER", `symbol ${i} flags`);
    const entryLengthPosition = reader.position;
    const length = reader.readBits(4, "TRUNCATED_HEADER", `symbol ${i} codeword length`);

    if ((flags & ~1) !== 0) {
      fail("BAD_SYMBOL_FLAGS", flagsPosition, `symbol ${i} has reserved flag bits set (0x${flags.toString(16)})`);
    }
    const isEscape = (flags & 1) === 1;
    if (isEscape) {
      escapeCount += 1;
      if (escapeCount > 1) {
        fail("INVALID_ESCAPE_COUNT", flagsPosition, "more than one escape symbol declared");
      }
    } else if (seen.has(methodId)) {
      fail("DUPLICATE_METHOD_ID", idPosition, `method id ${methodId} appears more than once`);
    } else {
      seen.add(methodId);
    }

    if (length < 1 || length > maxCodeLength) {
      fail(
        "INVALID_CODE_LENGTH",
        entryLengthPosition,
        `symbol ${i} codeword length ${length} must be in [1, ${maxCodeLength}]`,
      );
    }
    entries.push({ methodId, isEscape, length });
  }

  // Validate the code-length multiset before touching the payload: a complete
  // prefix code over the declared symbols requires the Kraft equality.
  let units = 0;
  for (const entry of entries) units += 2 ** (maxCodeLength - entry.length);
  const capacity = 2 ** maxCodeLength;
  if (units !== capacity) {
    fail(
      "CODE_LENGTH_SET_MISMATCH",
      entriesStart,
      `code-length set is not complete: Kraft units ${units} of ${capacity} ` +
        `(sum 2^-len = ${units}/${capacity})`,
    );
  }
  const hasEscape = entries.some((entry) => entry.isEscape);
  if (!hasEscape) {
    fail(
      "CODE_LENGTH_SET_MISMATCH",
      entriesStart,
      "declared code-length set has no escape symbol; unknown methods would be unrepresentable",
    );
  }

  const tokenCountPosition = reader.position;
  const tokenCount = reader.readBits(32, "TRUNCATED_HEADER", "token count");
  const payloadLengthPosition = reader.position;
  const payloadBitLength = reader.readBits(32, "TRUNCATED_HEADER", "payload bit length");
  const payloadStart = reader.position;

  // Internal consistency of (token count, payload length). Each token costs at
  // least 1 bit (shortest codeword) and at most L + 32 bits (longest codeword,
  // or escape plus its 32-bit id), so a payload length outside that window can
  // never be valid. Rejecting it here also stops a streaming decoder from
  // buffering forever on a corrupt length field.
  if (payloadBitLength < tokenCount) {
    fail(
      "PAYLOAD_OVERFLOW",
      payloadLengthPosition,
      `payload declares ${payloadBitLength} bit(s) for ${tokenCount} token(s); ` +
        `each token needs at least 1 bit`,
    );
  }
  const maxPayloadBits = tokenCount * (maxCodeLength + 32);
  if (payloadBitLength > maxPayloadBits) {
    fail(
      "PAYLOAD_OVERFLOW",
      payloadLengthPosition,
      `payload declares ${payloadBitLength} bit(s) for ${tokenCount} token(s) with L=${maxCodeLength}; ` +
        `at most ${maxPayloadBits} are possible`,
    );
  }

  if (payloadBitLength > reader.totalBits - payloadStart) {
    fail(
      "TRUNCATED_BATCH",
      payloadStart,
      `payload declares ${payloadBitLength} bits but only ${reader.totalBits - payloadStart} remain ` +
        `(token count field at bit ${tokenCountPosition}, payload length field at bit ${payloadLengthPosition})`,
    );
  }

  return { maxCodeLength, entries, tokenCount, payloadBitLength, payloadStart, entriesStart };
}

/**
 * Rebuild the canonical table from the transmitted (id, length) pairs alone.
 * Canonical order is (length asc, method id asc, escape last), independent of
 * the order the entries appeared in the header and independent of frequency,
 * so sender and receiver always agree.
 */
export function tableFromHeader(maxCodeLength: number, entries: readonly HeaderEntry[]): {
  symbols: WeightedSymbol[];
  lengths: number[];
  table: ReturnType<typeof buildCanonicalTable>;
  trie: ReturnType<typeof buildDecoderTrie>;
} {
  const symbols: WeightedSymbol[] = entries.map((entry) => ({
    methodId: entry.methodId,
    frequency: 1n, // unused for canonical assignment
    isEscape: entry.isEscape,
  }));
  const lengths = entries.map((entry) => entry.length);
  // buildCanonicalTable assigns by (length, id, escape), not by array order.
  const table = buildCanonicalTable(symbols, lengths, maxCodeLength);
  return { symbols, lengths, table, trie: buildDecoderTrie(table) };
}

/** Decode one frame. Accepts a single byte array or an iterable of chunks. */
export function decodeBatch(
  chunks: Uint8Array | Iterable<Uint8Array>,
  options: DecodeOptions = {},
): DecodedBatch {
  const reader = new ChunkBitReader(chunks);
  return decodeFromReader(reader, options);
}

function decodeFromReader(reader: ChunkBitReader, options: DecodeOptions): DecodedBatch {
  const header = readHeader(reader);
  const { table, trie } = tableFromHeader(header.maxCodeLength, header.entries);

  if (options.expectedCodebook !== undefined) {
    compareTables(options.expectedCodebook, table.entries, header.entriesStart);
  }

  // Defence in depth: verify the rebuilt codes really are prefix-free.
  verifyPrefixFree(table.entries, header.entriesStart);

  const payloadEnd = header.payloadStart + header.payloadBitLength;
  const payloadReader = new PrefixLimitedSource(reader, header.payloadStart, payloadEnd);

  const methodIds: number[] = [];
  const unknownMask: boolean[] = [];
  let knownTokenCount = 0;
  let unknownTokenCount = 0;

  for (let i = 0; i < header.tokenCount; i++) {
    const tokenStart = reader.position;
    const entry = readCodeword(payloadReader, trie, tokenStart);
    if (entry.isEscape) {
      const id = payloadReader.readBits(32, tokenStart);
      methodIds.push(id);
      unknownMask.push(true);
      unknownTokenCount += 1;
    } else {
      methodIds.push(entry.methodId);
      unknownMask.push(false);
      knownTokenCount += 1;
    }
  }

  const consumed = reader.position - header.payloadStart;
  if (consumed !== header.payloadBitLength) {
    if (consumed < header.payloadBitLength) {
      fail(
        "RESIDUAL_BITS",
        reader.position,
        `${header.tokenCount} tokens use ${consumed} payload bits; ` +
          `${header.payloadBitLength - consumed} declared bit(s) remain unused`,
      );
    }
    // Unreachable: PrefixLimitedSource stops reads at the payload boundary.
    fail(
      "PAYLOAD_OVERFLOW",
      payloadEnd,
      `payload consumed ${consumed} bits beyond the declared ${header.payloadBitLength}`,
    );
  }

  // Zero padding up to the next byte boundary.
  const frameEnd = Math.ceil(payloadEnd / 8) * 8;
  for (let bit = payloadEnd; bit < frameEnd; bit++) {
    const value = reader.tryReadBit();
    if (value === null) {
      fail("TRUNCATED_BATCH", bit, "input ended inside the frame's zero padding");
    }
    if (value !== 0) {
      fail("NONZERO_PADDING", bit, `padding bit ${bit - payloadEnd} of the final byte is set`);
    }
  }

  if (options.requireFrameEnd !== false && reader.position !== reader.totalBits) {
    fail(
      "TRAILING_GARBAGE",
      reader.position,
      `${reader.totalBits - reader.position} unexpected bit(s) after the frame`,
    );
  }

  return {
    table,
    trie,
    maxCodeLength: header.maxCodeLength,
    methodIds,
    unknownMask,
    knownTokenCount,
    unknownTokenCount,
    payloadBitLength: header.payloadBitLength,
    payloadStart: header.payloadStart,
    frameEnd,
  };
}

/**
 * A payload-limited view over the shared reader: reads that would cross the
 * declared payload end are rejected with `PAYLOAD_OVERFLOW` (the frame claims
 * more tokens than its payload length can hold — a metadata inconsistency,
 * not missing input), while a genuine end of input is `TRUNCATED_BATCH`.
 */
class PrefixLimitedSource {
  readonly reader: ChunkBitReader;
  readonly start: number;
  readonly end: number;

  constructor(reader: ChunkBitReader, start: number, end: number) {
    this.reader = reader;
    this.start = start;
    this.end = end;
  }

  get position(): number {
    return this.reader.position;
  }

  readBit(tokenStart: number): number {
    if (this.reader.position >= this.end) {
      fail(
        "PAYLOAD_OVERFLOW",
        this.end,
        `payload boundary at bit ${this.end} reached while reading the codeword that started at bit ${tokenStart}`,
      );
    }
    const bit = this.reader.tryReadBit();
    if (bit === null) {
      fail(
        "TRUNCATED_BATCH",
        this.reader.position,
        `input ended while reading the codeword that started at bit ${tokenStart}`,
      );
    }
    return bit;
  }

  readBits(count: number, tokenStart: number): number {
    let value = 0;
    for (let i = 0; i < count; i++) {
      if (this.reader.position >= this.end) {
        fail(
          "PAYLOAD_OVERFLOW",
          this.end,
          `payload boundary at bit ${this.end} reached inside the 32-bit escape payload that started at bit ${tokenStart}`,
        );
      }
      value = value * 2 + this.readBit(tokenStart);
    }
    return value;
  }
}

function readCodeword(
  source: PrefixLimitedSource,
  trie: ReturnType<typeof buildDecoderTrie>,
  tokenStart: number,
): CodeTableEntry {
  let node = trie.root;
  while (node.entry === null) {
    const bit = source.readBit(tokenStart);
    const next = node.children[bit];
    if (next === null) {
      // A complete canonical code has a full trie, so this can only happen for
      // a malformed table; report it precisely anyway.
      fail("INVALID_CODEWORD", source.position - 1, `no codeword matches the bits starting at bit ${tokenStart}`);
    }
    node = next;
  }
  return node.entry;
}

function verifyPrefixFree(entries: readonly CodeTableEntry[], position: number): void {
  const ordered = entries.slice().sort((a, b) => a.length - b.length || a.code - b.code);
  for (let i = 0; i < ordered.length; i++) {
    const longer = ordered[i]!;
    for (let j = 0; j < i; j++) {
      const shorter = ordered[j]!;
      if (shorter.length < longer.length) {
        if (Math.floor(longer.code / 2 ** (longer.length - shorter.length)) === shorter.code) {
          fail(
            "PREFIX_VIOLATION",
            position,
            `codeword ${shorter.code.toString(2).padStart(shorter.length, "0")} is a prefix of ` +
              `${longer.code.toString(2).padStart(longer.length, "0")}`,
          );
        }
      }
    }
  }
}

function compareTables(
  expected: Codebook,
  actual: readonly CodeTableEntry[],
  position: number,
): void {
  if (expected.table.entries.length !== actual.length) {
    fail(
      "CODE_LENGTH_SET_MISMATCH",
      position,
      `expected ${expected.table.entries.length} symbols, frame declares ${actual.length}`,
    );
  }
  const actualByKey = new Map<number, CodeTableEntry>();
  for (const entry of actual) {
    actualByKey.set(entry.isEscape ? ESCAPE_KEY : entry.methodId, entry);
  }
  for (const entry of expected.table.entries) {
    const key = entry.isEscape ? ESCAPE_KEY : entry.methodId;
    const other = actualByKey.get(key);
    const label = entry.isEscape ? "escape symbol" : `method ${entry.methodId}`;
    if (other === undefined) {
      fail("CODE_LENGTH_SET_MISMATCH", position, `${label} missing from the frame's table`);
    }
    if (other.length !== entry.length || other.code !== entry.code) {
      fail(
        "CODE_LENGTH_SET_MISMATCH",
        position,
        `${label} decoded as length ${other.length} code ${other.code}; expected length ${entry.length} code ${entry.code}`,
      );
    }
  }
}

/**
 * Decode a concatenation of frames. Every frame is byte-aligned and
 * self-delimiting; decoding continues until the input is exhausted.
 */
export function decodeBatchStream(
  chunks: Uint8Array | Iterable<Uint8Array>,
): DecodedBatch[] {
  const reader = new ChunkBitReader(chunks);
  const batches: DecodedBatch[] = [];
  while (reader.position < reader.totalBits) {
    batches.push(decodeFromReader(reader, { requireFrameEnd: false }));
  }
  return batches;
}

/** Convert a decoded batch's ids back into tokens. */
export function tokensFromDecoded(batch: DecodedBatch): StreamToken[] {
  return batch.methodIds.map((methodId) => ({ methodId }));
}

/** Re-export a couple of error types for convenience. */
export type { CodecErrorCode };
export { CodecError };
