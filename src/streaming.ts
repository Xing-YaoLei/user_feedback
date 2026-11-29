/**
 * Incremental frame-stream decoder.
 *
 * Bytes may arrive in arbitrary chunks: a chunk boundary can fall anywhere,
 * including inside a codeword or inside a 32-bit escape payload. The decoder
 * buffers bytes, attempts to decode the next frame whenever it can, and
 * distinguishes "need more bytes" (a truncation error while the stream is
 * still open) from a genuine framing error, which is surfaced immediately.
 *
 * Crash semantics: a frame is only reported after its token count, declared
 * payload length, zero padding and end-of-frame boundary all validate. A
 * producer that crashes mid-frame therefore yields a `TRUNCATED_*` error and
 * never a partially-populated batch; a consumer that crashes can be restarted
 * and fed the same persisted chunks, and each complete frame decodes
 * identically because frames are deterministic and independent of chunking.
 */

import { CodecError, type CodecErrorCode } from "./errors.ts";
import { decodeBatch, type DecodeOptions, type DecodedBatch } from "./framing.ts";

const NEED_MORE: ReadonlySet<CodecErrorCode> = new Set([
  "TRUNCATED_HEADER",
  "TRUNCATED_BATCH",
]);

export interface FrameStreamStats {
  /** Complete frames returned so far. */
  framesDecoded: number;
  /** Total bytes buffered (including bytes of the pending partial frame). */
  bytesBuffered: number;
  /** Bytes discarded after each completed frame. */
  bytesConsumed: number;
}

export class FrameStreamDecoder {
  private buffer = new Uint8Array(0);
  private options: DecodeOptions;
  private decodedFrames = 0;
  private consumedBytes = 0;

  constructor(options: DecodeOptions = {}) {
    this.options = options;
  }

  get stats(): FrameStreamStats {
    return {
      framesDecoded: this.decodedFrames,
      bytesBuffered: this.buffer.length,
      bytesConsumed: this.consumedBytes,
    };
  }

  /** Feed one chunk. */
  push(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    if (this.buffer.length === 0) {
      this.buffer = Uint8Array.from(chunk);
      return;
    }
    const merged = new Uint8Array(this.buffer.length + chunk.length);
    merged.set(this.buffer, 0);
    merged.set(chunk, this.buffer.length);
    this.buffer = merged;
  }

  /**
   * Try to decode the next complete frame.
   * Returns `null` when more bytes are needed (including the empty case).
   * Throws `CodecError` for malformed frames.
   */
  tryNextFrame(): DecodedBatch | null {
    if (this.buffer.length === 0) return null;
    let batch: DecodedBatch;
    try {
      batch = decodeBatch(this.buffer, { ...this.options, requireFrameEnd: false });
    } catch (error) {
      if (error instanceof CodecError && NEED_MORE.has(error.code)) {
        return null;
      }
      throw error;
    }
    const frameBytes = batch.frameEnd / 8;
    if (frameBytes <= 0 || frameBytes > this.buffer.length) {
      return null;
    }
    this.buffer = this.buffer.slice(frameBytes);
    this.decodedFrames += 1;
    this.consumedBytes += frameBytes;
    return batch;
  }

  /**
   * Signal end of input. Decodes any remaining complete frame, then raises
   * `TRUNCATED_*` if a partial frame is left over.
   */
  end(): DecodedBatch[] {
    const frames: DecodedBatch[] = [];
    for (;;) {
      const frame = this.tryNextFrame();
      if (frame === null) break;
      frames.push(frame);
    }
    if (this.buffer.length > 0) {
      // A partial frame remains. Re-run the single-frame decoder on it so the
      // precise truncation point is reported, shifted to an absolute stream
      // position.
      const remainingStart = this.consumedBytes * 8;
      try {
        decodeBatch(this.buffer, { ...this.options, requireFrameEnd: false });
      } catch (error) {
        if (error instanceof CodecError) {
          throw new CodecError(
            error.code,
            error.bitPosition + remainingStart,
            error.detail,
          );
        }
        throw error;
      }
      // Decoding succeeded but the frame extended past the buffer; this is
      // unreachable because a complete frame would have been returned by
      // tryNextFrame. Report conservatively.
      throw new CodecError(
        "TRUNCATED_BATCH",
        remainingStart + this.buffer.length * 8,
        `stream ended with ${this.buffer.length} unconsumed byte(s) forming a partial frame`,
      );
    }
    return frames;
  }
}

/**
 * Decode a whole stream incrementally, returning every frame. `onFrame` is
 * invoked as soon as each frame completes, which lets callers process frames
 * before the rest of the input arrives (interleaved consumption).
 */
export function decodeStreamIncrementally(
  chunks: Iterable<Uint8Array>,
  onFrame?: (batch: DecodedBatch, frameIndex: number) => void,
  options: DecodeOptions = {},
): DecodedBatch[] {
  const decoder = new FrameStreamDecoder(options);
  const frames: DecodedBatch[] = [];
  for (const chunk of chunks) {
    decoder.push(chunk);
    for (;;) {
      const frame = decoder.tryNextFrame();
      if (frame === null) break;
      frames.push(frame);
      onFrame?.(frame, frames.length - 1);
    }
  }
  for (const frame of decoder.end()) {
    frames.push(frame);
    onFrame?.(frame, frames.length - 1);
  }
  return frames;
}
