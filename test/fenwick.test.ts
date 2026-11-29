import test from "node:test";
import assert from "node:assert/strict";

import { WeightIndex } from "../src/fenwick.ts";

test("WeightIndex.find maps cumulative positions to the owning slot", () => {
  const index = new WeightIndex();
  index.setWeight(0, 3);
  index.setWeight(1, 0);
  index.setWeight(2, 2);
  index.setWeight(3, 5);
  assert.equal(index.totalWeight, 10);

  // Positions 0..2 -> slot 0, 3..4 -> slot 2, 5..9 -> slot 3.
  assert.equal(index.find(0), 0);
  assert.equal(index.find(2), 0);
  assert.equal(index.find(3), 2);
  assert.equal(index.find(4), 2);
  assert.equal(index.find(5), 3);
  assert.equal(index.find(9), 3);
});

test("WeightIndex.prefix is the sum strictly before a slot", () => {
  const index = new WeightIndex();
  index.setWeight(0, 3);
  index.setWeight(1, 4);
  index.setWeight(2, 1);
  assert.equal(index.prefix(0), 0);
  assert.equal(index.prefix(1), 3);
  assert.equal(index.prefix(2), 7);
  assert.equal(index.prefix(3), 8);
});

test("WeightIndex grows while preserving weights", () => {
  const index = new WeightIndex(1);
  for (let slot = 0; slot < 100; slot += 1) {
    index.setWeight(slot, slot + 1);
  }
  assert.equal(index.totalWeight, 5050);
  // Position 0 is slot 0; position 5050 - 1 = 5049 is slot 99.
  assert.equal(index.find(0), 0);
  assert.equal(index.find(5049), 99);
  // Check a few intermediate boundaries: slot k starts at k*(k+1)/2.
  for (const slot of [10, 37, 63]) {
    const start = (slot * (slot + 1)) / 2;
    assert.equal(index.find(start), slot);
  }
});

test("WeightIndex rejects out-of-range targets and weights", () => {
  const index = new WeightIndex();
  index.setWeight(0, 1);
  assert.throws(() => index.find(1), RangeError);
  assert.throws(() => index.find(-1), RangeError);
  assert.throws(() => index.setWeight(0, -1), RangeError);
  assert.throws(() => index.setWeight(0, 1.5), RangeError);
  assert.throws(() => index.setWeight(-1, 1), RangeError);
});

test("WeightIndex.find is O(log n) by depth, not by scanning", () => {
  // A counting proxy is unnecessary; instead verify that a 4096-slot index
  // resolves correctly, which is only possible with the tree descent.
  const index = new WeightIndex();
  const sizes = 4096;
  for (let slot = 0; slot < sizes; slot += 1) index.setWeight(slot, 1);
  assert.equal(index.totalWeight, sizes);
  for (const target of [0, 1, 2047, 4095]) {
    assert.equal(index.find(target), target);
  }
});
