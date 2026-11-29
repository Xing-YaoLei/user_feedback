/** 测试辅助：确定性伪随机、消息断言、组合枚举、字节变异。 */

import assert from "node:assert/strict";

/** 确定性 LCG（数值配方来自 Numerical Recipes），保证测试可重复。 */
export function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

/** 生成随机字节消息。 */
export function randomBytes(rng: () => number, length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    out[i] = Math.floor(rng() * 256);
  }
  return out;
}

/** 构造覆盖边界情况的一批消息：空消息、尾零、二进制、ASCII。 */
export function sampleMessages(rng: () => number): Uint8Array[] {
  return [
    new Uint8Array(0),
    new Uint8Array([0]),
    new Uint8Array([0, 0, 0]),
    new Uint8Array([1, 2, 3, 0, 0]),
    new Uint8Array([255, 254, 0, 127, 128]),
    randomBytes(rng, 17),
    randomBytes(rng, 64),
    new TextEncoder().encode("hello 批次编解码"),
  ];
}

/** 深度断言两批有序消息完全一致（含空消息与真实尾零）。 */
export function assertMessagesEqual(actual: readonly Uint8Array[], expected: readonly Uint8Array[]): void {
  assert.equal(actual.length, expected.length, "message count differs");
  for (let i = 0; i < expected.length; i++) {
    assert.deepEqual(actual[i], expected[i], `message ${i} differs`);
  }
}

/** 枚举 n 选 k 的全部下标组合（仅用于小规模穷举）。 */
export function* combinations(n: number, k: number): Generator<number[]> {
  const combo: number[] = [];
  function* walk(start: number): Generator<number[]> {
    if (combo.length === k) {
      yield [...combo];
      return;
    }
    for (let i = start; i <= n - (k - combo.length); i++) {
      combo.push(i);
      yield* walk(i + 1);
      combo.pop();
    }
  }
  yield* walk(0);
}

/** 返回翻转一个字节的副本，模拟传输损坏。 */
export function flipByte(data: Uint8Array, index: number): Uint8Array {
  const copy = data.slice();
  copy[index] = copy[index]! ^ 0xff;
  return copy;
}
