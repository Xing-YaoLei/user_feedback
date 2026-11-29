/**
 * RPC method identifier stream codec — public entry point.
 *
 * ```ts
 * import { buildCodebook, encodeBatch, decodeBatch } from "./src/index.ts";
 *
 * const codebook = buildCodebook({
 *   methods: [
 *     { methodId: 0x01020304, frequency: 500 },
 *     { methodId: 0xdeadbeef, frequency: 120 },
 *   ],
 *   escapeFrequency: 7,
 *   maxCodeLength: 5,
 * });
 *
 * const frame = encodeBatch(codebook, [{ methodId: 0x01020304 }, { methodId: 99 }]);
 * const decoded = decodeBatch(frame.bytes);
 * // decoded.methodIds === [0x01020304, 99]
 * ```
 *
 * See `README.md` for the frame format, the optimality contract and the
 * verification instructions.
 */

export {
  buildCodebook,
  orderSymbols,
  MAX_SYMBOLS,
  MAX_CODE_LENGTH,
  type Codebook,
  type CodebookSpec,
  type MethodFrequency,
} from "./codebook.ts";

export {
  computeOptimalLengths,
  isFeasible,
  lexicographicallyLess,
  type LengthAssignment,
  type WeightedSymbol,
} from "./lengths.ts";

export {
  buildCanonicalTable,
  buildDecoderTrie,
  canonicalOrder,
  ESCAPE_KEY,
  type CodeTable,
  type CodeTableEntry,
  type DecoderTrie,
  type DecoderTrieNode,
} from "./canonical.ts";

export {
  encodeBatch,
  encodeToken,
  decodeBatch,
  decodeBatchStream,
  estimatePayloadBits,
  tableFromHeader,
  tokensFromDecoded,
  type DecodedBatch,
  type DecodeOptions,
  type EncodedBatch,
  type EncodeBatchOptions,
  type HeaderEntry,
  type StreamToken,
} from "./framing.ts";

export {
  BitWriter,
  ChunkBitReader,
  readBitsAt,
  writeBitAt,
} from "./bits.ts";

export {
  FrameStreamDecoder,
  decodeStreamIncrementally,
  type FrameStreamStats,
} from "./streaming.ts";

export { CodecError, type CodecErrorCode } from "./errors.ts";
