/**
 * 批次 MDS 编解码模块公共入口。
 *
 * 运行方式：Node.js 内置 TypeScript 支持，无需编译。
 *   npm test                 运行全部断言测试
 *   node --test test/        等价命令
 */

export { CodecError } from "./errors.ts";
export type { ErrorCode } from "./errors.ts";
export {
  DEFAULT_BUDGET,
  MAX_K,
  MAX_N,
  Decoder,
  decodeShards,
  encode,
  validateParams,
} from "./codec.ts";
export { frameMessages, parseFrames } from "./framing.ts";
export {
  codingMatrix,
  invertMatrix,
  isInvertible,
  multiplyRowByMatrix,
  selectRows,
} from "./matrix.ts";
export type { Matrix } from "./matrix.ts";
export { gfAdd, gfDiv, gfInverse, gfMul, gfPow, mulNaive } from "./gf256.ts";
export { digestEqual, sha256Hex } from "./digest.ts";
export type {
  AddShardResult,
  Budget,
  CodecParams,
  DecodeResult,
  DecoderStatus,
  EncodeOptions,
  EncodeResult,
  Manifest,
  Shard,
} from "./types.ts";
