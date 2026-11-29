/**
 * 端到端编解码测试，覆盖题目要求的全部交错/崩溃场景：
 *  - 小批次枚举所有 k 片组合，逐组合恢复相同消息；
 *  - 缺片、损坏片、重复片、串批/参数冲突片均有明确状态；
 *  - 填充零只用于等长编码，空消息与真实尾零保留；
 *  - 原文摘要通过后才输出成功；
 *  - 声明长度先受工作预算检查。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CodecError,
  Decoder,
  DEFAULT_BUDGET,
  decodeShards,
  encode,
  validateParams,
} from "../src/index.ts";
import { sha256Hex } from "../src/digest.ts";
import {
  assertMessagesEqual,
  combinations,
  createRng,
  flipByte,
  randomBytes,
  sampleMessages,
} from "./helpers.ts";
import type { Budget, Manifest, Shard } from "../src/index.ts";

function expectCodecError(code: string): (error: unknown) => boolean {
  return (error: unknown) => error instanceof CodecError && error.code === code;
}

// ---------------------------------------------------------------- 参数校验

test("参数约束：1 <= k <= 16 且 k <= n <= 255", () => {
  for (const [k, n] of [[0, 3], [17, 20], [3, 2], [1, 256], [2.5, 4], [2, 4.5]] as const) {
    assert.throws(() => validateParams(k, n), expectCodecError("INVALID_PARAMETERS"));
    assert.throws(() => encode([], { k, n }), expectCodecError("INVALID_PARAMETERS"));
  }
  assert.doesNotThrow(() => validateParams(1, 1));
  assert.doesNotThrow(() => validateParams(16, 255));
});

// ---------------------------------------------------------------- 清单与系统型结构

test("编码器返回可信清单：原长度、消息数、参数、原文摘要与各片摘要齐全", () => {
  const rng = createRng(7);
  const messages = sampleMessages(rng);
  const { manifest, shards } = encode(messages, { k: 3, n: 5, batchId: "batch-A" });

  assert.equal(manifest.batchId, "batch-A");
  assert.equal(manifest.k, 3);
  assert.equal(manifest.n, 5);
  assert.equal(manifest.messageCount, messages.length);
  assert.match(manifest.payloadDigest, /^[0-9a-f]{64}$/);
  assert.equal(manifest.shardDigests.length, 5);
  assert.equal(shards.length, 5);

  // 前 k 片为等长原始分块，全部 n 片等长。
  const shardSize = Math.ceil(manifest.originalLength / 3);
  for (const shard of shards) {
    assert.equal(shard.data.length, shardSize);
    assert.equal(shard.digest, sha256Hex(shard.data));
  }
});

test("系统型：前 k 片直接等于填充后的原始分块", () => {
  const messages = [new Uint8Array([1, 2, 3, 4, 5])];
  const { manifest, shards } = encode(messages, { k: 2, n: 4 });
  const shardSize = Math.ceil(manifest.originalLength / 2);
  // 帧为 [0,0,0,5,1,2,3,4,5] 共 9 字节 → ceil(9/2)=5，末尾补 1 个零。
  assert.equal(manifest.originalLength, 9);
  assert.equal(shardSize, 5);
  const frame = new Uint8Array([0, 0, 0, 5, 1, 2, 3, 4, 5]);
  const padded = new Uint8Array(10);
  padded.set(frame, 0);
  assert.deepEqual(shards[0]!.data, padded.slice(0, 5));
  assert.deepEqual(shards[1]!.data, padded.slice(5, 10));
  // 两片拼接去填充后还原整帧。
  const joined = new Uint8Array(10);
  joined.set(shards[0]!.data, 0);
  joined.set(shards[1]!.data, 5);
  assert.deepEqual(joined.slice(0, 9), frame);
});

// ---------------------------------------------------------------- 穷举恢复

test("穷举：小批次每个 C(n,k) 组合都恢复出完全相同的消息", () => {
  const rng = createRng(11);
  const messages = sampleMessages(rng);
  const cases: Array<[number, number]> = [
    [1, 3],
    [2, 4],
    [2, 6],
    [3, 5],
    [4, 6],
    [5, 8],
  ];

  for (const [k, n] of cases) {
    const { manifest, shards } = encode(messages, { k, n, batchId: `exh-${k}-${n}` });
    let checked = 0;
    for (const combo of combinations(n, k)) {
      const decoder = new Decoder(manifest);
      for (const index of combo) {
        const result = decoder.addShard(shards[index]!);
        assert.equal(result.accepted, true);
      }
      const status = decoder.status();
      assert.equal(status.recoverable, true);
      assert.deepEqual(status.validIndices, [...combo].sort((a, b) => a - b));
      const decoded = decoder.decode();
      assertMessagesEqual(decoded.messages, messages);
      assert.deepEqual(decoded.usedIndices, [...combo].sort((a, b) => a - b));
      checked++;
    }
    assert.ok(checked > 0);
  }
});

test("仅用冗余片（无任何原始分块）同样可恢复", () => {
  const rng = createRng(13);
  const messages = sampleMessages(rng);
  const k = 4;
  const { manifest, shards } = encode(messages, { k, n: 8 });
  const decoder = new Decoder(manifest);
  for (let index = k; index < k * 2; index++) {
    decoder.addShard(shards[index]!);
  }
  assertMessagesEqual(decoder.decode().messages, messages);
});

test("大参数 k=16,n=255：随机 30 组 16 片组合全部恢复", () => {
  const rng = createRng(99);
  const messages = [randomBytes(rng, 137), randomBytes(rng, 251), new Uint8Array([0, 0])];
  const { manifest, shards } = encode(messages, { k: 16, n: 255 });
  for (let trial = 0; trial < 30; trial++) {
    const pool = new Set<number>();
    while (pool.size < 16) {
      pool.add(Math.floor(rng() * 255));
    }
    const decoder = new Decoder(manifest);
    for (const index of pool) {
      decoder.addShard(shards[index]!);
    }
    assertMessagesEqual(decoder.decode().messages, messages);
  }
});

test("投片顺序不影响恢复结果", () => {
  const rng = createRng(21);
  const messages = sampleMessages(rng);
  const { manifest, shards } = encode(messages, { k: 3, n: 5 });
  const decoder = new Decoder(manifest);
  for (const index of [4, 0, 2]) {
    decoder.addShard(shards[index]!);
  }
  assertMessagesEqual(decoder.decode().messages, messages);
});

// ---------------------------------------------------------------- 缺片/损坏/重复状态

test("缺片：不足 k 个合法分片时状态明确且拒绝输出", () => {
  const rng = createRng(31);
  const { manifest, shards } = encode(sampleMessages(rng), { k: 3, n: 5 });
  const decoder = new Decoder(manifest);
  decoder.addShard(shards[0]!);
  decoder.addShard(shards[2]!);
  const status = decoder.status();
  assert.equal(status.recoverable, false);
  assert.deepEqual(status.validIndices, [0, 2]);
  assert.deepEqual(status.missingIndices, [1, 3, 4]);
  assert.throws(() => decoder.decode(), expectCodecError("INSUFFICIENT_SHARDS"));
});

test("损坏片按清单摘要剔除，其余合法片仍可恢复", () => {
  const rng = createRng(41);
  const messages = sampleMessages(rng);
  const { manifest, shards } = encode(messages, { k: 3, n: 5 });
  const decoder = new Decoder(manifest);

  const corruptedShard: Shard = {
    ...shards[0]!,
    data: flipByte(shards[0]!.data, 0),
  };
  const result = decoder.addShard(corruptedShard);
  assert.equal(result.accepted, false);
  assert.equal(result.reason, "corrupted");

  for (const index of [1, 2, 3, 4]) {
    decoder.addShard(shards[index]!);
  }
  const status = decoder.status();
  assert.deepEqual(status.corrupted, [0]);
  assert.deepEqual(status.validIndices, [1, 2, 3, 4]);
  assert.equal(status.recoverable, true);
  assertMessagesEqual(decoder.decode().messages, messages);
});

test("损坏片达到 k 个时无法恢复，缺片与损坏片状态分列", () => {
  const rng = createRng(43);
  const { manifest, shards } = encode(sampleMessages(rng), { k: 3, n: 5 });
  const decoder = new Decoder(manifest);
  for (const index of [0, 1, 2]) {
    const verdict = decoder.addShard({ ...shards[index]!, data: flipByte(shards[index]!.data, 1) });
    assert.equal(verdict.reason, "corrupted");
  }
  decoder.addShard(shards[3]!);
  decoder.addShard(shards[4]!);
  const status = decoder.status();
  assert.deepEqual(status.corrupted, [0, 1, 2]);
  assert.equal(status.recoverable, false);
  assert.throws(() => decoder.decode(), expectCodecError("INSUFFICIENT_SHARDS"));
});

test("长度不符的分片按损坏处理，不进入有效秩", () => {
  const rng = createRng(47);
  const { manifest, shards } = encode(sampleMessages(rng), { k: 2, n: 4 });
  const decoder = new Decoder(manifest);
  const wrongLength: Shard = { ...shards[0]!, data: new Uint8Array(shards[0]!.data.length + 1) };
  assert.equal(decoder.addShard(wrongLength).reason, "corrupted");
  assert.deepEqual(decoder.status().corrupted, [0]);
});

test("重复片不增加有效秩：同一分片投 k 次仍只有 1 个有效片", () => {
  const rng = createRng(53);
  const { manifest, shards } = encode(sampleMessages(rng), { k: 3, n: 5 });
  const decoder = new Decoder(manifest);
  for (let i = 0; i < 3; i++) {
    const verdict = decoder.addShard(shards[2]!);
    assert.equal(verdict.reason, i === 0 ? "accepted" : "duplicate");
  }
  const status = decoder.status();
  assert.deepEqual(status.validIndices, [2]);
  assert.deepEqual(status.duplicates, [2, 2]);
  assert.equal(status.recoverable, false);
  assert.throws(() => decoder.decode(), expectCodecError("INSUFFICIENT_SHARDS"));
});

test("混合场景：损坏 + 重复 + 合法片共存时状态完整且可恢复", () => {
  const rng = createRng(59);
  const messages = sampleMessages(rng);
  const { manifest, shards } = encode(messages, { k: 3, n: 6 });
  const decoder = new Decoder(manifest);

  decoder.addShard({ ...shards[1]!, data: flipByte(shards[1]!.data, 2) }); // 损坏
  decoder.addShard(shards[0]!);
  decoder.addShard(shards[0]!); // 重复
  decoder.addShard(shards[3]!);
  decoder.addShard(shards[4]!);
  decoder.addShard(shards[4]!); // 重复

  const status = decoder.status();
  assert.deepEqual(status.validIndices, [0, 3, 4]);
  assert.deepEqual(status.corrupted, [1]);
  assert.deepEqual(status.duplicates, [0, 4]);
  assert.equal(status.recoverable, true);
  assertMessagesEqual(decoder.decode().messages, messages);
});

// ---------------------------------------------------------------- 参数冲突独立报错

test("跨批次分片触发 param_conflict 独立记录，绝不合并", () => {
  const rng = createRng(61);
  const messages = sampleMessages(rng);
  const { manifest, shards } = encode(messages, { k: 2, n: 4, batchId: "A" });
  const other = encode(sampleMessages(createRng(62)), { k: 2, n: 4, batchId: "B" });
  const decoder = new Decoder(manifest);

  const verdict = decoder.addShard(other.shards[0]!);
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.reason, "param_conflict");
  assert.equal(decoder.status().conflicts.length, 1);
  assert.deepEqual(decoder.status().validIndices, []);

  // 同批次合法片仍正常接收。
  decoder.addShard(shards[0]!);
  decoder.addShard(shards[1]!);
  assertMessagesEqual(decoder.decode().messages, messages);
});

test("k/n 参数不一致的分片触发 param_conflict", () => {
  const rng = createRng(67);
  const messages = sampleMessages(rng);
  const { manifest, shards } = encode(messages, { k: 3, n: 5 });
  const other = encode(messages, { k: 2, n: 5 });
  const decoder = new Decoder(manifest);
  assert.equal(decoder.addShard(other.shards[0]!).reason, "param_conflict");
  assert.equal(decoder.status().conflicts.length, 1);
});

test("序号越界分片按 invalid_index 拒绝", () => {
  const rng = createRng(71);
  const { manifest, shards } = encode(sampleMessages(rng), { k: 2, n: 4 });
  const decoder = new Decoder(manifest);
  const verdict = decoder.addShard({ ...shards[0]!, index: 4 });
  assert.equal(verdict.reason, "invalid_index");
  assert.deepEqual(decoder.status().rejected, [4]);
});

// ---------------------------------------------------------------- 摘要与清单

test("清单原文摘要被篡改时拒绝输出 DIGEST_MISMATCH", () => {
  const rng = createRng(73);
  const { manifest, shards } = encode(sampleMessages(rng), { k: 3, n: 5 });
  const tampered: Manifest = { ...manifest, payloadDigest: "0".repeat(64) };
  const decoder = new Decoder(tampered);
  for (const index of [0, 2, 4]) {
    decoder.addShard(shards[index]!);
  }
  assert.throws(() => decoder.decode(), expectCodecError("DIGEST_MISMATCH"));
});

test("清单原长度被篡改：去填充后摘要不匹配，拒绝输出", () => {
  // 构造 originalLength % k !== 0 的载荷：把长度 +1 后 ceil(/k) 不变，
  // 分片仍通过摘要，错误在恢复后的原文摘要校验处才暴露。
  const rng = createRng(79);
  const messages = sampleMessages(rng);
  const { manifest, shards } = encode(messages, { k: 3, n: 5 });
  assert.notEqual(manifest.originalLength % 3, 0);
  const shardSize = Math.ceil(manifest.originalLength / 3);
  assert.equal(Math.ceil((manifest.originalLength + 1) / 3), shardSize);
  const tampered: Manifest = { ...manifest, originalLength: manifest.originalLength + 1 };
  const decoder = new Decoder(tampered);
  for (const index of [1, 3, 4]) {
    const verdict = decoder.addShard(shards[index]!);
    assert.equal(verdict.accepted, true);
  }
  assert.throws(() => decoder.decode(), expectCodecError("DIGEST_MISMATCH"));
});

test("清单原长度被篡改且改变等长尺寸：分片在长度检查处即判损坏", () => {
  const messages = [new Uint8Array([0xaa]), new Uint8Array([0xbb])];
  const { manifest, shards } = encode(messages, { k: 5, n: 7 }); // 载荷 10，整除
  const tampered: Manifest = { ...manifest, originalLength: manifest.originalLength - 5 };
  const decoder = new Decoder(tampered);
  const verdict = decoder.addShard(shards[0]!);
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.reason, "corrupted");
});

test("结构非法的清单被拒绝", () => {
  const rng = createRng(83);
  const { manifest } = encode(sampleMessages(rng), { k: 2, n: 4 });
  assert.throws(
    () => new Decoder({ ...manifest, payloadDigest: "not-a-digest" }),
    expectCodecError("MALFORMED_MANIFEST"),
  );
  assert.throws(
    () => new Decoder({ ...manifest, shardDigests: manifest.shardDigests.slice(0, 3) }),
    expectCodecError("MALFORMED_MANIFEST"),
  );
  assert.throws(
    () => new Decoder({ ...manifest, batchId: "" }),
    expectCodecError("MALFORMED_MANIFEST"),
  );
});

// ---------------------------------------------------------------- 边界：空消息、尾零、填充

test("空批次：零长度载荷、零长度分片可正常恢复为空消息列表", () => {
  const { manifest, shards } = encode([], { k: 2, n: 4, batchId: "empty" });
  assert.equal(manifest.originalLength, 0);
  assert.equal(manifest.messageCount, 0);
  for (const shard of shards) {
    assert.equal(shard.data.length, 0);
  }
  const decoder = new Decoder(manifest);
  for (const index of [1, 3]) {
    decoder.addShard(shards[index]!);
  }
  const result = decoder.decode();
  assert.deepEqual(result.messages, []);
});

test("单条空消息：长度前缀为 0 的帧被完整保留", () => {
  const { manifest, shards } = encode([new Uint8Array(0)], { k: 1, n: 3 });
  assert.equal(manifest.originalLength, 4);
  const result = decodeShards(manifest, [shards[2]!]);
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0]!.length, 0);
});

test("真实尾零与填充零不混淆：不同尾零形态逐字节还原", () => {
  const messages = [
    new Uint8Array([0]),
    new Uint8Array([1, 0]),
    new Uint8Array([0, 0, 0]),
    new Uint8Array([9, 8, 7, 0, 0, 0]),
  ];
  const { manifest, shards } = encode(messages, { k: 3, n: 5 });
  // 该载荷长度不是 3 的倍数，存在真实填充零。
  assert.notEqual(manifest.originalLength % 3, 0);
  for (const combo of combinations(5, 3)) {
    const decoder = new Decoder(manifest);
    for (const index of combo) {
      decoder.addShard(shards[index]!);
    }
    assertMessagesEqual(decoder.decode().messages, messages);
  }
});

test("载荷恰好整除 k 时无填充，恢复仍一致", () => {
  // 两条各 1 字节的消息：4+1 + 4+1 = 10 字节，取 k=5，恰好整除。
  const messages = [new Uint8Array([0xaa]), new Uint8Array([0xbb])];
  const { manifest, shards } = encode(messages, { k: 5, n: 7 });
  assert.equal(manifest.originalLength % 5, 0);
  assertMessagesEqual(decodeShards(manifest, shards.slice(2, 7)).messages, messages);
});

// ---------------------------------------------------------------- 工作预算

test("编码侧工作预算：超 maxBytes 拒绝且不产出分片", () => {
  const tight: Budget = { maxBytes: 8, maxMessages: 16 };
  assert.throws(
    () => encode([new Uint8Array(16)], { k: 2, n: 4, budget: tight }),
    expectCodecError("BUDGET_EXCEEDED"),
  );
});

test("解码侧清单声明长度先过预算：超限拒绝构造解码器", () => {
  const rng = createRng(89);
  const { manifest } = encode(sampleMessages(rng), { k: 2, n: 4 });
  const tight: Budget = { maxBytes: 4, maxMessages: 16 };
  assert.throws(() => new Decoder(manifest, tight), expectCodecError("MALFORMED_MANIFEST"));
});

test("分片声明长度先过预算：超 maxBytes 直接抛 BUDGET_EXCEEDED", () => {
  const rng = createRng(97);
  const { manifest, shards } = encode(sampleMessages(rng), { k: 2, n: 4 });
  const tight: Budget = { maxBytes: 8, maxMessages: 16 };
  const smallManifest: Manifest = { ...manifest, originalLength: 4 };
  const decoder = new Decoder(smallManifest, tight);
  const oversized: Shard = { ...shards[0]!, data: new Uint8Array(9) };
  assert.throws(() => decoder.addShard(oversized), expectCodecError("BUDGET_EXCEEDED"));
});

test("缺省预算可正常处理常规批次", () => {
  const rng = createRng(101);
  const messages = sampleMessages(rng);
  const { manifest, shards } = encode(messages, { k: 3, n: 5 });
  assertMessagesEqual(decodeShards(manifest, shards.slice(0, 3)).messages, messages);
  assert.ok(DEFAULT_BUDGET.maxBytes > 0);
});

// ---------------------------------------------------------------- 入口与防护

test("decodeShards 便捷入口支持含重复/损坏片的分片集合", () => {
  const rng = createRng(103);
  const messages = sampleMessages(rng);
  const { manifest, shards } = encode(messages, { k: 2, n: 4 });
  const mixed = [
    shards[0]!,
    shards[0]!, // 重复
    { ...shards[1]!, data: flipByte(shards[1]!.data, 0) }, // 损坏
    shards[2]!, // 合法冗余片，凑齐 2 个不同合法片
  ];
  assertMessagesEqual(decodeShards(manifest, mixed).messages, messages);
});

test("解码器内部保存副本：调用方事后变异分片不影响恢复", () => {
  const rng = createRng(107);
  const messages = sampleMessages(rng);
  const { manifest, shards } = encode(messages, { k: 2, n: 4 });
  const decoder = new Decoder(manifest);
  const shardCopy = shards[0]!.data.slice();
  decoder.addShard(shards[0]!);
  shards[0]!.data[0] = shards[0]!.data[0]! ^ 0x01; // 事后篡改原对象
  decoder.addShard(shards[1]!);
  assertMessagesEqual(decoder.decode().messages, messages);
  assert.equal(shardCopy.length > 0, true);
});

test("k=1 边界：任一分片（含唯一冗余片）即恢复整批", () => {
  const messages = [new Uint8Array([7, 7, 7]), new Uint8Array(0)];
  const { manifest, shards } = encode(messages, { k: 1, n: 3 });
  for (const shard of shards) {
    assertMessagesEqual(decodeShards(manifest, [shard]).messages, messages);
  }
});

test("k=n 边界：无冗余时必须集齐全部 k 片", () => {
  const rng = createRng(109);
  const messages = sampleMessages(rng);
  const { manifest, shards } = encode(messages, { k: 4, n: 4 });
  const decoder = new Decoder(manifest);
  for (const index of [0, 1, 2]) {
    decoder.addShard(shards[index]!);
  }
  assert.equal(decoder.status().recoverable, false);
  decoder.addShard(shards[3]!);
  assertMessagesEqual(decoder.decode().messages, messages);
});
