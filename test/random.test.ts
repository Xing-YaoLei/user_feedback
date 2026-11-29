import test from "node:test";
import assert from "node:assert/strict";

import {
  CryptoRandomSource,
  SeededRandomSource,
  ScriptedRandomSource,
  createSeededRandomSource,
} from "../src/random.ts";
import { QueueRandomSource } from "./helpers.ts";

function frequencies(
  source: SeededRandomSource,
  bound: number,
  samples: number,
): Map<number, number> {
  const counts = new Map<number, number>();
  for (let i = 0; i < samples; i += 1) {
    const value = source.nextInt(bound);
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return counts;
}

test("SeededRandomSource is deterministic for the same seed", () => {
  const a = new SeededRandomSource("mesh");
  const b = new SeededRandomSource("mesh");
  for (let i = 0; i < 50; i += 1) {
    assert.equal(a.nextInt(1000), b.nextInt(1000));
  }
});

test("SeededRandomSource is roughly uniform at small bounds", () => {
  const counts = frequencies(new SeededRandomSource(7), 3, 30_000);
  assert.equal(counts.size, 3);
  for (const count of counts.values()) {
    // Expected 10000 each; a generous band still catches a biased sampler.
    assert.ok(count > 8500 && count < 11_500, `count ${count} out of band`);
  }
});

test("SeededRandomSource handles bounds above 2^32", () => {
  const bound = 2 ** 33;
  const source = new SeededRandomSource(11);
  for (let i = 0; i < 20; i += 1) {
    const value = source.nextInt(bound);
    assert.ok(Number.isSafeInteger(value));
    assert.ok(value >= 0 && value < bound);
  }
  // A very small bound inside the large-bound path still respects the range.
  const large = new SeededRandomSource(11);
  const small = large.nextInt(bound);
  assert.ok(small < bound);
});

test("CryptoRandomSource yields values inside the requested bound", () => {
  const source = new CryptoRandomSource();
  for (const bound of [1, 2, 3, 7, 1000, 2 ** 32, 2 ** 40]) {
    for (let i = 0; i < 25; i += 1) {
      const value = source.nextInt(bound);
      assert.ok(Number.isSafeInteger(value));
      assert.ok(value >= 0 && value < bound, `${value} not below ${bound}`);
    }
  }
});

test("random sources reject invalid bounds", () => {
  const seeded = new SeededRandomSource(1);
  for (const bound of [0, -1, 1.5, Number.NaN, Infinity, 2 ** 60]) {
    assert.throws(() => seeded.nextInt(bound), RangeError);
  }
  assert.throws(() => new CryptoRandomSource().nextInt(0), RangeError);
});

test("ScriptedRandomSource replays an explicit sequence with validation", () => {
  const source = new ScriptedRandomSource([1, 0, 4]);
  assert.equal(source.nextInt(5), 1);
  assert.equal(source.nextInt(3), 0);
  assert.equal(source.nextInt(7), 4);
  assert.deepEqual(source.history, [
    { bound: 5, value: 1 },
    { bound: 3, value: 0 },
    { bound: 7, value: 4 },
  ]);
  assert.throws(() => source.nextInt(10), /exhausted/);
});

test("ScriptedRandomSource rejects an out-of-bound scripted value", () => {
  const source = new ScriptedRandomSource([5]);
  assert.throws(() => source.nextInt(5), RangeError);
});

test("createSeededRandomSource matches the class", () => {
  const viaFactory = createSeededRandomSource(3);
  const viaClass = new SeededRandomSource(3);
  assert.equal(viaFactory.nextInt(99), viaClass.nextInt(99));
});

test("QueueRandomSource records the bounds it was asked for", () => {
  const source = new QueueRandomSource([0, 0]);
  source.nextInt(4);
  source.nextInt(6);
  assert.deepEqual(source.calls, [
    { bound: 4, value: 0 },
    { bound: 6, value: 0 },
  ]);
});
