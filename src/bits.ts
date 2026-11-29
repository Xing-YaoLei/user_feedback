/**
 * MSB-first bit I/O.
 *
 * Bits are packed starting from the most significant bit of byte 0. A frame may
 * end mid-byte; the unused low bits of the final byte are zero padding.
 *
 * `ChunkBitReader` consumes a sequence of byte chunks, so a caller may hand
 * over input that has been split at arbitrary byte boundaries: codewords and
 * 32-bit escape payloads may straddle both byte and chunk boundaries. All
 * positions are absolute bit offsets from the first bit of the first chunk.
 */

import { CodecError, type CodecErrorCode } from "./errors.ts";

export class BitWriter {
  private readonly out: number[] = [];
  private current = 0;
  private used = 0;
  private total = 0;

  /** Number of significant bits written so far (padding excluded). */
  get bitLength(): number {
    return this.total;
  }

  writeBit(bit: number): void {
    if (bit !== 0 && bit !== 1) {
      throw new CodecError("INVALID_ARGUMENT", this.total, "bit must be 0 or 1");
    }
    this.current = (this.current << 1) | bit;
    this.used += 1;
    this.total += 1;
    if (this.used === 8) {
      this.out.push(this.current & 0xff);
      this.current = 0;
      this.used = 0;
    }
  }

  /**
   * Write the low `count` bits of `value`, most significant first.
   * `count` must be an integer in `[0, 32]`; `value` must fit in `count` bits.
   */
  writeBits(value: number, count: number): void {
    if (!Number.isInteger(count) || count < 0 || count > 32) {
      throw new CodecError(
        "INVALID_ARGUMENT",
        this.total,
        `bit count must be an integer in [0, 32], got ${String(count)}`,
      );
    }
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
      throw new CodecError(
        "INVALID_ARGUMENT",
        this.total,
        `value must be an unsigned 32-bit integer, got ${String(value)}`,
      );
    }
    if (count < 32 && value >= 2 ** count) {
      throw new CodecError(
        "INVALID_ARGUMENT",
        this.total,
        `value ${value} does not fit in ${count} bit(s)`,
      );
    }
    for (let i = count - 1; i >= 0; i--) {
      this.writeBit(Math.floor(value / 2 ** i) % 2);
    }
  }

  /** Append the first `bitLength` bits of `bytes`. */
  writeRawBits(bytes: Uint8Array, bitLength: number): void {
    for (let i = 0; i < bitLength; i++) {
      this.writeBit((bytes[i >> 3]! >> (7 - (i & 7))) & 1);
    }
  }

  /** Serialise, zero-padding the final partial byte. The writer stays usable. */
  toBytes(): Uint8Array {
    const copy = this.out.slice();
    if (this.used > 0) {
      copy.push((this.current << (8 - this.used)) & 0xff);
    }
    return Uint8Array.from(copy);
  }
}

export class ChunkBitReader {
  private readonly chunks: Uint8Array[];
  private chunkIndex = 0;
  private bitInChunk = 0;
  private absolute = 0;

  /** Total number of bits available across all chunks. */
  readonly totalBits: number;

  /**
   * Accept either a single `Uint8Array` (one chunk) or an iterable of byte
   * chunks. Chunks are consumed left to right; a chunk boundary may fall in the
   * middle of a codeword or of a 32-bit escape payload.
   */
  constructor(chunks: Uint8Array | ArrayBuffer | Iterable<Uint8Array | ArrayBuffer>) {
    if (chunks instanceof Uint8Array) {
      this.chunks = [chunks];
    } else if (chunks instanceof ArrayBuffer) {
      this.chunks = [new Uint8Array(chunks)];
    } else {
      this.chunks = Array.from(chunks, (chunk) =>
        chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk),
      );
    }
    let bits = 0;
    for (const chunk of this.chunks) bits += chunk.length * 8;
    this.totalBits = bits;
  }

  /** Absolute position of the next unread bit. */
  get position(): number {
    return this.absolute;
  }

  /** Move past exhausted chunks; returns the current location or null. */
  private locate(): { chunk: Uint8Array; bit: number } | null {
    while (this.chunkIndex < this.chunks.length) {
      const chunk = this.chunks[this.chunkIndex]!;
      if (this.bitInChunk < chunk.length * 8) {
        return { chunk, bit: this.bitInChunk };
      }
      this.chunkIndex += 1;
      this.bitInChunk = 0;
    }
    return null;
  }

  /** Read one bit, or return null when the input is exhausted. */
  tryReadBit(): number | null {
    const location = this.locate();
    if (location === null) return null;
    const byte = location.chunk[location.bit >> 3]!;
    const bit = (byte >> (7 - (location.bit & 7))) & 1;
    this.bitInChunk += 1;
    this.absolute += 1;
    return bit;
  }

  private readBitOrFail(code: CodecErrorCode, context: string): number {
    const bit = this.tryReadBit();
    if (bit === null) {
      throw new CodecError(
        code,
        this.absolute,
        `${context}: input ended at bit ${this.absolute}`,
      );
    }
    return bit;
  }

  /** Read `count` bits (integer in `[0, 32]`) as an unsigned number. */
  readBits(count: number, code: CodecErrorCode, context: string): number {
    if (!Number.isInteger(count) || count < 0 || count > 32) {
      throw new CodecError(
        "INVALID_ARGUMENT",
        this.absolute,
        `bit count must be an integer in [0, 32], got ${String(count)}`,
      );
    }
    let value = 0;
    for (let i = 0; i < count; i++) {
      value = value * 2 + this.readBitOrFail(code, context);
    }
    return value;
  }
}

/** Read `count` bits at absolute position `start` (no reader required). */
export function readBitsAt(bytes: Uint8Array, start: number, count: number): number {
  let value = 0;
  for (let i = 0; i < count; i++) {
    const position = start + i;
    const byte = bytes[position >> 3]!;
    value = value * 2 + ((byte >> (7 - (position & 7))) & 1);
  }
  return value;
}

/** Set the single bit at absolute position `position` (test/diagnostic helper). */
export function writeBitAt(bytes: Uint8Array, position: number, value: number): void {
  const mask = 1 << (7 - (position & 7));
  if (value === 1) bytes[position >> 3]! |= mask;
  else bytes[position >> 3]! &= ~mask & 0xff;
}
