/**
 * Response-body compression for gRPC-Web.
 *
 * A response advertises its compression through the `grpc-encoding` response
 * header.  When it is `gzip`, data frames carrying the compressed bit (flag
 * `0x01`) hold a gzip member instead of the raw message; the decoder inflates
 * them back to the message payload.  The identity encoding means no frame is
 * compressed, so a compressed flag remains an error.
 *
 * Decompression is bounded two ways so a "gzip bomb" can never exhaust memory:
 *
 *  - the *compressed* frame still goes through the ordinary frame and
 *    `maxUnparsedBytes` limits, so the bytes received on the wire are capped
 *    exactly like an uncompressed frame;
 *  - the inflated payload is produced with `maxOutputLength` set to
 *    `maxMessageSize`, so inflation aborts as soon as the decoded message would
 *    exceed the message limit, before allocating the oversized output.
 *
 * The trailer frame is never compressed (gRPC-Web forbids it), so it is
 * rejected before this module is ever asked to inflate one.
 */

import zlib from 'node:zlib';

import { DecompressionError, UnsupportedCompressionError } from './errors.ts';

/** Encodings this decoder knows how to negotiate. */
export type GrpcEncoding = 'identity' | 'gzip';

export const IDENTITY_ENCODING: GrpcEncoding = 'identity';
export const GZIP_ENCODING: GrpcEncoding = 'gzip';

/**
 * Parse a `grpc-encoding` response-header value.  Parameters are not defined
 * for this header, but a trailing `;` section is tolerated the same way the
 * Content-Type parser tolerates `charset`.  A missing/empty value means
 * identity.  Any other token is an encoding we cannot decode.
 */
export function parseGrpcEncoding(value: string | undefined): GrpcEncoding {
  if (value === undefined) return IDENTITY_ENCODING;
  const token = value.split(';', 1)[0]!.trim().toLowerCase();
  if (token === '' || token === IDENTITY_ENCODING) return IDENTITY_ENCODING;
  if (token === GZIP_ENCODING) return GZIP_ENCODING;
  throw new UnsupportedCompressionError(
    `unsupported grpc-encoding ${JSON.stringify(value)}; only "identity" and "gzip" are supported`,
  );
}

/** A one-shot, stateless inflater for complete compressed frames. */
export interface Decompressor {
  readonly encoding: GrpcEncoding;
  /**
   * Inflate one complete compressed frame payload.  The result never exceeds
   * `maxOutputLength` bytes: an oversized payload throws rather than returning
   * a truncated or oversized buffer.
   */
  decompress(payload: Uint8Array, maxOutputLength: number): Buffer;
}

/** Inflate gzip members, turning every zlib failure into a typed error. */
export class GzipDecompressor implements Decompressor {
  readonly encoding = GZIP_ENCODING;

  decompress(payload: Uint8Array, maxOutputLength: number): Buffer {
    try {
      // `maxOutputLength` makes zlib stop at the message limit instead of
      // allocating the full (potentially enormous) inflated size.
      return zlib.gunzipSync(payload, { maxOutputLength });
    } catch (error) {
      if (error instanceof RangeError && (error as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') {
        throw error;
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new DecompressionError(`could not inflate gzip frame: ${detail}`, { cause: error });
    }
  }
}

/** Build the decompressor for a negotiated response encoding. */
export function createDecompressor(encoding: GrpcEncoding): Decompressor | null {
  if (encoding === GZIP_ENCODING) return new GzipDecompressor();
  return null;
}
