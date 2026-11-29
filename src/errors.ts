/**
 * Error type shared by every part of the codec.
 *
 * Every decoding failure reports an absolute `bitPosition`, counted from the
 * first bit of the byte buffer handed to the decoder (bit 0 is the most
 * significant bit of byte 0). Header errors point at the offending field;
 * payload errors point at the exact bit where the problem was detected, and a
 * stream that ends early reports the first missing bit.
 */

export type CodecErrorCode =
  // --- configuration / table construction -------------------------------
  | "EMPTY_METHOD_SET"
  | "TOO_MANY_SYMBOLS"
  | "DUPLICATE_METHOD_ID"
  | "INVALID_METHOD_ID"
  | "INVALID_FREQUENCY"
  | "INVALID_MAX_CODE_LENGTH"
  | "INSUFFICIENT_CAPACITY"
  | "INVALID_ARGUMENT"
  // --- header parsing ---------------------------------------------------
  | "TRUNCATED_HEADER"
  | "BAD_MAGIC"
  | "BAD_VERSION"
  | "BAD_SYMBOL_COUNT"
  | "BAD_SYMBOL_FLAGS"
  | "INVALID_ESCAPE_COUNT"
  | "INVALID_CODE_LENGTH"
  | "PREFIX_VIOLATION"
  | "CODE_LENGTH_SET_MISMATCH"
  // --- payload decoding -------------------------------------------------
  | "TRUNCATED_BATCH"
  | "PAYLOAD_OVERFLOW"
  | "INVALID_CODEWORD"
  | "RESIDUAL_BITS"
  | "NONZERO_PADDING"
  | "TRAILING_GARBAGE";

export class CodecError extends Error {
  readonly code: CodecErrorCode;
  readonly bitPosition: number;
  /** Human-readable detail without the `CODE at bit N:` prefix. */
  readonly detail: string;

  constructor(code: CodecErrorCode, bitPosition: number, detail: string) {
    super(`${code} at bit ${bitPosition}: ${detail}`);
    this.name = "CodecError";
    this.code = code;
    this.bitPosition = bitPosition;
    this.detail = detail;
  }
}

export function fail(code: CodecErrorCode, bitPosition: number, detail: string): never {
  throw new CodecError(code, bitPosition, detail);
}
