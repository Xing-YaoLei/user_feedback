/**
 * 批次 MDS 编解码器。
 *
 * 编码流程：
 *   有序消息 → 4 字节长度前缀封装 → 零填充至 k 的整数倍 →
 *   GF(256) 系统型 MDS 生成矩阵产出 n 个等长分片（前 k 片为原始分块）→
 *   计算原文与各片摘要，生成可信清单。
 *
 * 解码流程（见 {@link Decoder}）：
 *   只合并同批次同参数分片 → 按清单摘要剔除损坏片 → 重复片不增秩 →
 *   集齐任意 k 个不同合法分片后求逆恢复 → 去填充 → 原文摘要校验 →
 *   按内部消息边界拆帧，保留空消息与真实尾零。
 */

import { randomUUID } from "node:crypto";
import { digestEqual, sha256Hex } from "./digest.ts";
import { CodecError } from "./errors.ts";
import { frameMessages, parseFrames } from "./framing.ts";
import { gfMul } from "./gf256.ts";
import { codingMatrix, invertMatrix, selectRows } from "./matrix.ts";
import type {
  AddShardResult,
  Budget,
  DecodeResult,
  DecoderStatus,
  EncodeOptions,
  EncodeResult,
  Manifest,
  Shard,
} from "./types.ts";

/** 缺省工作预算：64 MiB 字节、100 万条消息。 */
export const DEFAULT_BUDGET: Budget = {
  maxBytes: 64 * 1024 * 1024,
  maxMessages: 1_000_000,
};

const HEX64 = /^[0-9a-f]{64}$/;
export const MAX_K = 16;
export const MAX_N = 255;

/** 校验 1 <= k <= 16 且 k <= n <= 255。 */
export function validateParams(k: number, n: number): void {
  if (!Number.isInteger(k) || !Number.isInteger(n)) {
    throw new CodecError("INVALID_PARAMETERS", `k and n must be integers, got k=${k}, n=${n}`);
  }
  if (k < 1 || k > MAX_K) {
    throw new CodecError("INVALID_PARAMETERS", `k must satisfy 1 <= k <= ${MAX_K}, got ${k}`);
  }
  if (n < k || n > MAX_N) {
    throw new CodecError("INVALID_PARAMETERS", `n must satisfy k <= n <= ${MAX_N}, got k=${k}, n=${n}`);
  }
}

/**
 * 对一批有序字节消息进行系统型 MDS 分片编码。
 */
export function encode(messages: readonly Uint8Array[], options: EncodeOptions): EncodeResult {
  validateParams(options.k, options.n);
  const budget = options.budget ?? DEFAULT_BUDGET;
  const { k, n } = options;
  const batchId = options.batchId ?? randomUUID();

  for (const [i, message] of messages.entries()) {
    if (!(message instanceof Uint8Array)) {
      throw new CodecError(
        "INVALID_PARAMETERS",
        `message at index ${i} is not a Uint8Array`,
      );
    }
  }

  // 1. 长度前缀封装（内部已做预算检查）。
  const payload = frameMessages(messages, budget);
  const originalLength = payload.length;

  // 2. 零填充至 k 的整数倍，保证 k 个原始分块等长。
  const shardSize = Math.ceil(originalLength / k);
  const paddedLength = shardSize * k;
  const padded = new Uint8Array(paddedLength);
  padded.set(payload, 0);

  // 3. 系统型分片：前 k 片直接取自填充缓冲。
  const matrix = codingMatrix(k, n);
  const shards: Shard[] = [];
  const shardDigests: string[] = new Array<string>(n);
  const dataShards: Uint8Array[] = [];

  for (let index = 0; index < k; index++) {
    const data = padded.slice(index * shardSize, (index + 1) * shardSize);
    dataShards.push(data);
  }

  for (let index = 0; index < n; index++) {
    let data: Uint8Array;
    if (index < k) {
      data = dataShards[index]!;
    } else {
      // 冗余片 = 生成矩阵对应行对 k 个数据片的 GF(256) 线性组合。
      data = new Uint8Array(shardSize);
      const coeffs = matrix[index]!;
      for (let j = 0; j < k; j++) {
        const coefficient = coeffs[j];
        if (coefficient === 0) {
          continue;
        }
        const source = dataShards[j];
        for (let col = 0; col < shardSize; col++) {
          data[col] ^= gfMul(coefficient, source[col]);
        }
      }
    }
    const digest = sha256Hex(data);
    shardDigests[index] = digest;
    shards.push({ batchId, k, n, index, data, digest });
  }

  const manifest: Manifest = {
    batchId,
    k,
    n,
    originalLength,
    messageCount: messages.length,
    payloadDigest: sha256Hex(payload),
    shardDigests,
  };

  return { manifest, shards };
}

/**
 * 增量解码器：接收可能重复、损坏、串批、缺片的分片，
 * 维持每份分片的明确处置状态，并在集齐任意 k 个合法分片时恢复整批。
 */
export class Decoder {
  private readonly manifest: Manifest;
  private readonly budget: Budget;
  private readonly expectedShardSize: number;
  private readonly valid = new Map<number, Uint8Array>();
  private readonly corruptedIndices: number[] = [];
  private readonly duplicateIndices: number[] = [];
  private readonly rejectedIndices: number[] = [];
  private readonly conflictMessages: string[] = [];

  constructor(manifest: Manifest, budget: Budget = DEFAULT_BUDGET) {
    validateManifest(manifest, budget);
    this.manifest = manifest;
    this.budget = budget;
    this.expectedShardSize = Math.ceil(manifest.originalLength / manifest.k);
  }

  /**
   * 投入一个分片。正常的接收/拒绝通过返回值与 status() 体现，不抛异常；
   * 仅工作预算被突破时抛出 BUDGET_EXCEEDED（硬性安全护栏）。
   */
  addShard(shard: Shard): AddShardResult {
    // 1. 批次与参数冲突：独立识别、独立记录，绝不与本批分片合并。
    if (
      shard.batchId !== this.manifest.batchId ||
      shard.k !== this.manifest.k ||
      shard.n !== this.manifest.n
    ) {
      const message =
        `shard ${shard.index} belongs to batch ` +
        `${JSON.stringify(shard.batchId)} with k=${shard.k}, n=${shard.n}, ` +
        `expected batch ${JSON.stringify(this.manifest.batchId)} with ` +
        `k=${this.manifest.k}, n=${this.manifest.n}`;
      this.conflictMessages.push(message);
      return { accepted: false, reason: "param_conflict", index: shard.index, message };
    }

    // 2. 序号结构性校验。
    if (!Number.isInteger(shard.index) || shard.index < 0 || shard.index >= this.manifest.n) {
      this.rejectedIndices.push(shard.index);
      return {
        accepted: false,
        reason: "invalid_index",
        index: shard.index,
        message: `shard index out of range 0..${this.manifest.n - 1}`,
      };
    }

    // 3. 声明长度先过工作预算，不按不可信值分配。
    if (shard.data.length > this.budget.maxBytes) {
      throw new CodecError(
        "BUDGET_EXCEEDED",
        `shard ${shard.index} declares ${shard.data.length} bytes, budget is ${this.budget.maxBytes}`,
        { declared: shard.data.length, budget: this.budget.maxBytes },
      );
    }

    // 4. 清单规定的等长尺寸与摘要校验：损坏片在此被剔除。
    if (shard.data.length !== this.expectedShardSize) {
      const message =
        `shard ${shard.index} has length ${shard.data.length}, ` +
        `manifest requires ${this.expectedShardSize}`;
      this.corruptedIndices.push(shard.index);
      return { accepted: false, reason: "corrupted", index: shard.index, message };
    }
    const expectedDigest = this.manifest.shardDigests[shard.index]!;
    if (!digestEqual(sha256Hex(shard.data), expectedDigest)) {
      this.corruptedIndices.push(shard.index);
      return {
        accepted: false,
        reason: "corrupted",
        index: shard.index,
        message: `shard ${shard.index} digest does not match manifest`,
      };
    }

    // 5. 重复片：记录但不增加有效秩。
    if (this.valid.has(shard.index)) {
      this.duplicateIndices.push(shard.index);
      return {
        accepted: false,
        reason: "duplicate",
        index: shard.index,
        message: `shard ${shard.index} already present; duplicate adds no rank`,
      };
    }

    this.valid.set(shard.index, shard.data.slice());
    return { accepted: true, reason: "accepted", index: shard.index };
  }

  /** 当前分片处置状态快照：缺片、损坏、重复、冲突均可显式观察。 */
  status(): DecoderStatus {
    const validIndices = [...this.valid.keys()].sort((a, b) => a - b);
    const present = new Set(validIndices);
    const missingIndices: number[] = [];
    for (let i = 0; i < this.manifest.n; i++) {
      if (!present.has(i)) {
        missingIndices.push(i);
      }
    }
    return {
      batchId: this.manifest.batchId,
      k: this.manifest.k,
      n: this.manifest.n,
      validIndices,
      corrupted: [...this.corruptedIndices],
      duplicates: [...this.duplicateIndices],
      rejected: [...this.rejectedIndices],
      conflicts: [...this.conflictMessages],
      missingIndices,
      recoverable: validIndices.length >= this.manifest.k,
    };
  }

  /**
   * 集齐任意 k 个不同合法分片即可恢复；不足 k 个时抛 INSUFFICIENT_SHARDS。
   * 恢复结果必须通过原文摘要校验，否则抛 DIGEST_MISMATCH，绝不输出可疑数据。
   */
  decode(): DecodeResult {
    const status = this.status();
    const { k, n } = this.manifest;
    if (status.validIndices.length < k) {
      throw new CodecError(
        "INSUFFICIENT_SHARDS",
        `need ${k} valid distinct shards, have ${status.validIndices.length}`,
        { status },
      );
    }

    // 任取 k 个合法分片（MDS 性质保证任意 k 行可逆）。
    const usedIndices = status.validIndices.slice(0, k);
    const generator = codingMatrix(k, n);
    const subMatrix = selectRows(generator, usedIndices);
    const inverse = invertMatrix(subMatrix);

    // 恢复 k 个数据片：data_j[c] = XOR_s inverse[j][s] * shard_s[c]。
    const recoveredShards: Uint8Array[] = [];
    for (let j = 0; j < k; j++) {
      const recovered = new Uint8Array(this.expectedShardSize);
      for (let s = 0; s < k; s++) {
        const coefficient = inverse[j]![s]!;
        if (coefficient === 0) {
          continue;
        }
        const source = this.valid.get(usedIndices[s]!);
        if (source === undefined) {
          // 不可达：usedIndices 全部来自 valid 映射的键。
          throw new CodecError("INSUFFICIENT_SHARDS", "internal: selected shard missing");
        }
        for (let col = 0; col < this.expectedShardSize; col++) {
          recovered[col] ^= gfMul(coefficient, source[col]);
        }
      }
      recoveredShards.push(recovered);
    }

    // 拼接后按原长度去掉仅用于等长编码的填充零。
    const paddedLength = this.expectedShardSize * k;
    const padded = concatShards(recoveredShards, paddedLength);
    const payload = padded.slice(0, this.manifest.originalLength);

    // 原文摘要通过后才允许输出成功。
    if (!digestEqual(sha256Hex(payload), this.manifest.payloadDigest)) {
      throw new CodecError(
        "DIGEST_MISMATCH",
        "recovered payload digest does not match the trusted manifest",
        { usedIndices },
      );
    }

    const messages = parseFrames(payload, this.budget);
    if (messages.length !== this.manifest.messageCount) {
      throw new CodecError(
        "MALFORMED_BATCH",
        `recovered ${messages.length} messages but manifest declares ${this.manifest.messageCount}`,
        { usedIndices },
      );
    }

    return { manifest: this.manifest, messages, usedIndices };
  }
}

/**
 * 一次性便捷解码：把同一清单下的分片全部投入新解码器后恢复。
 * 分片的重复、损坏、串批情况可通过返回前调用方自行使用 {@link Decoder} 观察；
 * 本函数在分片不足或摘要失败时抛错。
 */
export function decodeShards(
  manifest: Manifest,
  shards: readonly Shard[],
  budget: Budget = DEFAULT_BUDGET,
): DecodeResult {
  const decoder = new Decoder(manifest, budget);
  for (const shard of shards) {
    decoder.addShard(shard);
  }
  return decoder.decode();
}

/** 结构性校验清单本身（清单同样是不可信输入）。 */
function validateManifest(manifest: Manifest, budget: Budget): void {
  if (manifest === null || typeof manifest !== "object") {
    throw new CodecError("MALFORMED_MANIFEST", "manifest must be an object");
  }
  validateParams(manifest.k, manifest.n);

  if (typeof manifest.batchId !== "string" || manifest.batchId.length === 0) {
    throw new CodecError("MALFORMED_MANIFEST", "manifest.batchId must be a non-empty string");
  }
  if (
    !Number.isSafeInteger(manifest.originalLength) ||
    manifest.originalLength < 0 ||
    manifest.originalLength > budget.maxBytes
  ) {
    throw new CodecError(
      "MALFORMED_MANIFEST",
      "manifest.originalLength must be a non-negative integer within budget",
      { originalLength: manifest.originalLength },
    );
  }
  if (
    !Number.isSafeInteger(manifest.messageCount) ||
    manifest.messageCount < 0 ||
    manifest.messageCount > budget.maxMessages
  ) {
    throw new CodecError(
      "MALFORMED_MANIFEST",
      "manifest.messageCount must be a non-negative integer within budget",
    );
  }
  if (typeof manifest.payloadDigest !== "string" || !HEX64.test(manifest.payloadDigest)) {
    throw new CodecError("MALFORMED_MANIFEST", "manifest.payloadDigest must be 64 hex chars");
  }
  if (!Array.isArray(manifest.shardDigests) || manifest.shardDigests.length !== manifest.n) {
    throw new CodecError(
      "MALFORMED_MANIFEST",
      "manifest.shardDigests must be an array of length n",
    );
  }
  for (const digest of manifest.shardDigests) {
    if (typeof digest !== "string" || !HEX64.test(digest)) {
      throw new CodecError("MALFORMED_MANIFEST", "each shard digest must be 64 hex chars");
    }
  }
}

/** 拼接 k 个等长分片；总长度由调用方按可信参数计算。 */
function concatShards(shards: readonly Uint8Array[], totalLength: number): Uint8Array {
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const shard of shards) {
    out.set(shard, offset);
    offset += shard.length;
  }
  return out;
}
