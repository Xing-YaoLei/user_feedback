/** 长度前缀封装、拆帧与工作预算测试。 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { CodecError } from "../src/errors.ts";
import { frameMessages, parseFrames } from "../src/framing.ts";
import { createRng, randomBytes } from "./helpers.ts";
import type { Budget } from "../src/types.ts";

const budget: Budget = { maxBytes: 1024, maxMessages: 32 };

test("封装后拆帧还原：空消息、尾零、二进制全部保留", () => {
  const rng = createRng(42);
  const messages = [
    new Uint8Array(0),
    new Uint8Array([0]),
    new Uint8Array([0, 0, 0, 0]),
    new Uint8Array([1, 2, 3]),
    randomBytes(rng, 300),
  ];
  const framed = frameMessages(messages, budget);
  const parsed = parseFrames(framed, budget);
  assert.deepEqual(parsed, messages);
});

test("空批次封装为零长度载荷，拆帧得到空数组", () => {
  const framed = frameMessages([], budget);
  assert.equal(framed.length, 0);
  assert.deepEqual(parseFrames(framed, budget), []);
});

test("长度前缀为 4 字节大端编码", () => {
  const framed = frameMessages([new Uint8Array(258)], budget);
  assert.equal(framed[0], 0);
  assert.equal(framed[1], 0);
  assert.equal(framed[2], 1);
  assert.equal(framed[3], 2);
});

test("不可信声明长度超过实际缓冲区：拒绝并报 MALFORMED_BATCH，不按声明分配", () => {
  // 伪造一帧：声称 100 字节，实际只给 2 字节。
  const forged = new Uint8Array([0, 0, 0, 100, 0x41, 0x42]);
  assert.throws(
    () => parseFrames(forged, budget),
    (error: unknown) => error instanceof CodecError && error.code === "MALFORMED_BATCH",
  );
});

test("截断的长度前缀被拒绝", () => {
  const truncated = new Uint8Array([0, 0, 1]);
  assert.throws(
    () => parseFrames(truncated, budget),
    (error: unknown) => error instanceof CodecError && error.code === "MALFORMED_BATCH",
  );
});

test("声明长度先过工作预算：超过 maxBytes 报 BUDGET_EXCEEDED", () => {
  const tight: Budget = { maxBytes: 10, maxMessages: 32 };
  const forged = new Uint8Array([0, 0, 0, 11, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  assert.throws(
    () => parseFrames(forged, tight),
    (error: unknown) => error instanceof CodecError && error.code === "BUDGET_EXCEEDED",
  );
});

test("消息条数预算同时约束编码与解码", () => {
  const tight: Budget = { maxBytes: 1024, maxMessages: 1 };
  assert.throws(
    () => frameMessages([new Uint8Array([1]), new Uint8Array([2])], tight),
    (error: unknown) => error instanceof CodecError && error.code === "BUDGET_EXCEEDED",
  );
  const framed = frameMessages([new Uint8Array([1]), new Uint8Array([2])], budget);
  assert.throws(
    () => parseFrames(framed, tight),
    (error: unknown) => error instanceof CodecError && error.code === "BUDGET_EXCEEDED",
  );
});

test("字节数预算约束编码侧总长度", () => {
  const tight: Budget = { maxBytes: 5, maxMessages: 32 };
  assert.throws(
    () => frameMessages([new Uint8Array(10)], tight),
    (error: unknown) => error instanceof CodecError && error.code === "BUDGET_EXCEEDED",
  );
});
