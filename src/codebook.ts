/**
 * Codebook: ordering, optimal length assignment, and canonical codes.
 *
 * An alphabet is up to 32 symbols: one or more known RPC methods (32-bit
 * identifiers) plus exactly one escape pseudo-symbol. Every symbol carries a
 * strictly positive integer frequency (a `bigint` internally, so arbitrarily
 * large counts stay exact).
 */

import {
  buildCanonicalTable,
  buildDecoderTrie,
  type CodeTable,
  type DecoderTrie,
} from "./canonical.ts";
import { CodecError } from "./errors.ts";
import {
  computeOptimalLengths,
  isFeasible,
  type LengthAssignment,
  type WeightedSymbol,
} from "./lengths.ts";

/** A known method with its positive frequency. */
export interface MethodFrequency {
  /** Unsigned 32-bit method identifier (0 .. 4294967295). */
  methodId: number;
  /** Strictly positive occurrence count. */
  frequency: number | bigint;
}

/** Input to the table solver. */
export interface CodebookSpec {
  /** Known methods, at least one; at most 31 because escape takes a slot. */
  methods: readonly MethodFrequency[];
  /** Strictly positive frequency for the escape pseudo-symbol. */
  escapeFrequency: number | bigint;
  /** Maximum codeword length `L`, an integer in `[1, 8]`. */
  maxCodeLength: number;
}

/** A fully solved codebook. */
export interface Codebook {
  methods: readonly MethodFrequency[];
  escapeFrequency: number | bigint;
  maxCodeLength: number;
  /** Symbols in table order: frequency desc, method id asc, escape last. */
  symbols: WeightedSymbol[];
  /** Codeword lengths aligned with `symbols`. */
  lengths: readonly number[];
  /** Exact minimal weighted cost `sum frequency * length`. */
  cost: bigint;
  /** Sum of all symbol frequencies. */
  totalFrequency: bigint;
  table: CodeTable;
  trie: DecoderTrie;
}

export const MAX_SYMBOLS = 32;
export const MAX_CODE_LENGTH = 8;

function asPositiveBigInt(value: number | bigint, label: string): bigint {
  if (typeof value === "bigint") {
    if (value <= 0n) {
      throw new CodecError(
        "INVALID_FREQUENCY",
        0,
        `${label} must be a positive integer, got ${value.toString()}`,
      );
    }
    return value;
  }
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new CodecError(
      "INVALID_FREQUENCY",
      0,
      `${label} must be a positive safe integer or bigint, got ${String(value)}`,
    );
  }
  return BigInt(value);
}

/**
 * Sort symbols into table order: frequency descending, method id ascending,
 * escape after all equal-frequency methods.
 */
export function orderSymbols(symbols: readonly WeightedSymbol[]): WeightedSymbol[] {
  return symbols.slice().sort((a, b) => {
    if (a.frequency !== b.frequency) return a.frequency > b.frequency ? -1 : 1;
    if (a.isEscape !== b.isEscape) return a.isEscape ? 1 : -1;
    return a.methodId - b.methodId;
  });
}

/**
 * Build the optimal length-limited codebook.
 *
 * @throws {CodecError} `EMPTY_METHOD_SET`, `TOO_MANY_SYMBOLS`,
 *   `DUPLICATE_METHOD_ID`, `INVALID_METHOD_ID`, `INVALID_FREQUENCY`,
 *   `INVALID_MAX_CODE_LENGTH`, or `INSUFFICIENT_CAPACITY`.
 */
export function buildCodebook(spec: CodebookSpec): Codebook {
  const methods = spec.methods;
  if (!Array.isArray(methods) || methods.length === 0) {
    throw new CodecError(
      "EMPTY_METHOD_SET",
      0,
      "at least one known method is required",
    );
  }

  const L = spec.maxCodeLength;
  if (!Number.isInteger(L) || L < 1 || L > MAX_CODE_LENGTH) {
    throw new CodecError(
      "INVALID_MAX_CODE_LENGTH",
      0,
      `max code length must be an integer in [1, ${MAX_CODE_LENGTH}], got ${String(L)}`,
    );
  }

  const symbolCount = methods.length + 1; // methods + escape
  if (symbolCount > MAX_SYMBOLS) {
    throw new CodecError(
      "TOO_MANY_SYMBOLS",
      0,
      `at most ${MAX_SYMBOLS} symbols are supported (including escape); ` +
        `got ${methods.length} methods + 1 escape = ${symbolCount}`,
    );
  }

  const seen = new Set<number>();
  const raw: WeightedSymbol[] = [];
  for (const method of methods) {
    const id = method.methodId;
    if (!Number.isInteger(id) || id < 0 || id > 0xffffffff) {
      throw new CodecError(
        "INVALID_METHOD_ID",
        0,
        `method id must be an unsigned 32-bit integer, got ${String(id)}`,
      );
    }
    if (seen.has(id)) {
      throw new CodecError(
        "DUPLICATE_METHOD_ID",
        0,
        `method id ${id} appears more than once`,
      );
    }
    seen.add(id);
    raw.push({
      methodId: id,
      frequency: asPositiveBigInt(method.frequency, `frequency of method ${id}`),
      isEscape: false,
    });
  }

  const escapeFrequency = asPositiveBigInt(spec.escapeFrequency, "escape frequency");
  raw.push({ methodId: 0, frequency: escapeFrequency, isEscape: true });

  if (!isFeasible(symbolCount, L)) {
    throw new CodecError(
      "INSUFFICIENT_CAPACITY",
      0,
      `${symbolCount} symbols cannot be encoded with codeword length <= ${L} ` +
        `(capacity ${2 ** L}); reduce the method set or raise max code length`,
    );
  }

  const symbols = orderSymbols(raw);
  const assignment: LengthAssignment = computeOptimalLengths(symbols, {
    maxCodeLength: L,
  });
  const table = buildCanonicalTable(symbols, assignment.lengths, L);
  const trie = buildDecoderTrie(table);

  let totalFrequency = 0n;
  for (const symbol of symbols) totalFrequency += symbol.frequency;

  return {
    methods: methods.map((m) => ({ ...m })),
    escapeFrequency: spec.escapeFrequency,
    maxCodeLength: L,
    symbols,
    lengths: assignment.lengths,
    cost: assignment.cost,
    totalFrequency,
    table,
    trie,
  };
}
