/**
 * Canonical code construction from a length vector.
 *
 * Codewords are assigned in canonical order: ascending codeword length, then
 * ascending 32-bit method id; the escape pseudo-symbol sorts after every real
 * method of the same length. Canonical order never depends on frequency, so a
 * receiver that knows only the transmitted (method id, length) pairs rebuilds
 * exactly the same codewords.
 *
 * A length set satisfying the Kraft equality (`sum 2^-len == 1`) yields a
 * complete, prefix-free canonical assignment, so the checks here are
 * assertions against internal bugs rather than user-facing validation.
 */

import type { WeightedSymbol } from "./lengths.ts";

/** Sentinel key for the escape symbol in maps. Real ids are 0 .. 2^32-1. */
export const ESCAPE_KEY = -1;

export interface CodeTableEntry {
  /** 32-bit method id; 0 for the escape entry (see `isEscape`). */
  methodId: number;
  isEscape: boolean;
  /** Position in table order (frequency desc, id asc, escape last). */
  tableIndex: number;
  /** Codeword length in bits. */
  length: number;
  /** Codeword value in the low `length` bits. */
  code: number;
}

export interface CodeTable {
  maxCodeLength: number;
  /** Entries indexed by table order. */
  entries: CodeTableEntry[];
  /** Lookup by method id; escape is under `ESCAPE_KEY`. */
  byKey: Map<number, CodeTableEntry>;
}

export interface DecoderTrieNode {
  children: [DecoderTrieNode | null, DecoderTrieNode | null];
  entry: CodeTableEntry | null;
}

export interface DecoderTrie {
  root: DecoderTrieNode;
}

/**
 * Indices in canonical order: length asc, method id asc, escape last within a
 * length class.
 */
export function canonicalOrder(
  symbols: readonly WeightedSymbol[],
  lengths: readonly number[],
): number[] {
  if (symbols.length !== lengths.length) {
    throw new Error("internal: symbols/lengths length mismatch");
  }
  const indices = symbols.map((_, index) => index);
  indices.sort((ia, ib) => {
    const la = lengths[ia]!;
    const lb = lengths[ib]!;
    if (la !== lb) return la - lb;
    const sa = symbols[ia]!;
    const sb = symbols[ib]!;
    if (sa.isEscape !== sb.isEscape) return sa.isEscape ? 1 : -1;
    return sa.methodId - sb.methodId;
  });
  return indices;
}

/**
 * Build the canonical table. `symbols[i]` receives `lengths[i]`; the returned
 * `entries` array is in the input (table) order so it can be serialised
 * verbatim by the sender.
 */
export function buildCanonicalTable(
  symbols: readonly WeightedSymbol[],
  lengths: readonly number[],
  maxCodeLength: number,
): CodeTable {
  const count = symbols.length;
  if (count !== lengths.length) {
    throw new Error("internal: symbols/lengths length mismatch");
  }
  if (count === 0) {
    throw new Error("internal: empty symbol set");
  }

  const entries: CodeTableEntry[] = new Array(count);
  const order = canonicalOrder(symbols, lengths);

  let code = 0;
  let previousLength = 0;
  for (const index of order) {
    const length = lengths[index]!;
    if (!Number.isInteger(length) || length < 1 || length > maxCodeLength) {
      throw new Error(`internal: codeword length ${String(length)} out of range`);
    }
    code <<= length - previousLength;
    if (code >= 2 ** length) {
      throw new Error("internal: Kraft sum exceeds 1");
    }
    entries[index] = {
      methodId: symbols[index]!.methodId,
      isEscape: symbols[index]!.isEscape,
      tableIndex: index,
      length,
      code,
    };
    code += 1;
    previousLength = length;
  }

  const byKey = new Map<number, CodeTableEntry>();
  for (const entry of entries) {
    const key = entry.isEscape ? ESCAPE_KEY : entry.methodId;
    if (byKey.has(key)) {
      throw new Error("internal: duplicate symbol key");
    }
    byKey.set(key, entry);
  }

  return { maxCodeLength, entries, byKey };
}

/** Canonical decoding trie; a complete table yields a full binary trie. */
export function buildDecoderTrie(table: CodeTable): DecoderTrie {
  const root: DecoderTrieNode = { children: [null, null], entry: null };
  for (const entry of table.entries) {
    let node = root;
    for (let i = entry.length - 1; i >= 0; i--) {
      const bit = Math.floor(entry.code / 2 ** i) % 2;
      let child = node.children[bit];
      if (child === null) {
        child = { children: [null, null], entry: null };
        node.children[bit] = child;
      }
      node = child;
    }
    if (node.entry !== null) {
      throw new Error("internal: duplicate codeword");
    }
    node.entry = entry;
  }
  return { root };
}
