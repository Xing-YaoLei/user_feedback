/**
 * Helpers for building hand-crafted frames, including deliberately malformed
 * ones, plus layout constants so tests can assert exact bit positions.
 */

import { BitWriter, writeBitAt } from "../../src/bits.ts";

export const MAGIC = 0x524d4331;
export const VERSION = 1;

/** Header layout constants (bits). */
export const LAYOUT = {
  magic: { start: 0, width: 32 },
  version: { start: 32, width: 8 },
  maxCodeLength: { start: 40, width: 8 },
  symbolCount: { start: 48, width: 8 },
  entriesStart: 56,
  entryWidth: 44, // 32 id + 8 flags + 4 length
  entry: (index: number) => ({
    methodId: { start: 56 + index * 44, width: 32 },
    flags: { start: 56 + index * 44 + 32, width: 8 },
    length: { start: 56 + index * 44 + 40, width: 4 },
  }),
  tokenCount: (symbolCount: number) => ({ start: 56 + symbolCount * 44, width: 32 }),
  payloadBitLength: (symbolCount: number) => ({ start: 56 + symbolCount * 44 + 32, width: 32 }),
  payloadStart: (symbolCount: number) => 56 + symbolCount * 44 + 64,
} as const;

export interface RawEntry {
  methodId: number;
  isEscape: boolean;
  length: number;
  /** Override the flags byte (for corruption tests). */
  flags?: number;
}

export interface RawFrameOptions {
  maxCodeLength: number;
  entries: RawEntry[];
  tokenCount: number;
  /** Payload bits as a string of '0'/'1'. */
  payload: string;
  /** Overrides (for corruption tests). */
  magic?: number;
  version?: number;
  symbolCount?: number;
  payloadBitLength?: number;
}

/** Serialise a frame from raw fields. */
export function buildRawFrame(options: RawFrameOptions): Uint8Array {
  const writer = new BitWriter();
  writer.writeBits(options.magic ?? MAGIC, 32);
  writer.writeBits(options.version ?? VERSION, 8);
  writer.writeBits(options.maxCodeLength, 8);
  writer.writeBits(options.symbolCount ?? options.entries.length, 8);
  for (const entry of options.entries) {
    writer.writeBits(entry.isEscape ? 0 : entry.methodId, 32);
    writer.writeBits(entry.flags ?? (entry.isEscape ? 1 : 0), 8);
    writer.writeBits(entry.length, 4);
  }
  writer.writeBits(options.tokenCount, 32);
  writer.writeBits(options.payloadBitLength ?? options.payload.length, 32);
  for (const char of options.payload) {
    if (char !== "0" && char !== "1") throw new Error(`bad payload char ${char}`);
    writer.writeBit(char === "1" ? 1 : 0);
  }
  return writer.toBytes();
}

/** Return a copy of `bytes` with the bit at absolute `position` set to `value`. */
export function withBit(bytes: Uint8Array, position: number, value: 0 | 1): Uint8Array {
  const copy = Uint8Array.from(bytes);
  writeBitAt(copy, position, value);
  return copy;
}

/** Read the bit at absolute `position`. */
export function bitAt(bytes: Uint8Array, position: number): number {
  return (bytes[position >> 3]! >> (7 - (position & 7))) & 1;
}

/** Concatenate byte arrays. */
export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/**
 * Canonical codeword for a symbol, computed independently of `src/canonical.ts`
 * so tests can cross-check the implementation. Ordering: length asc, id asc,
 * escape last.
 */
export function referenceCanonicalCodes(
  entries: Array<{ methodId: number; isEscape: boolean; length: number }>,
): Map<string, { length: number; code: number }> {
  const sorted = entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => {
      if (a.entry.length !== b.entry.length) return a.entry.length - b.entry.length;
      if (a.entry.isEscape !== b.entry.isEscape) return a.entry.isEscape ? 1 : -1;
      return a.entry.methodId - b.entry.methodId;
    });
  const result = new Map<string, { length: number; code: number }>();
  let code = 0;
  let previous = 0;
  for (const { entry } of sorted) {
    code <<= entry.length - previous;
    const key = entry.isEscape ? "escape" : `method:${entry.methodId}`;
    result.set(key, { length: entry.length, code });
    code += 1;
    previous = entry.length;
  }
  return result;
}
