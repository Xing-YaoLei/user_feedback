import test from "node:test";
import assert from "node:assert/strict";

import { WeightIndex } from "../src/fenwick.ts";
import { SeededRandomSource } from "../src/random.ts";

test("WeightIndex matches a naive cumulative reference under random edits", () => {
  const random = new SeededRandomSource("fenwick-fuzz");
  const index = new WeightIndex(1);
  const reference: number[] = [];

  for (let step = 0; step < 2000; step += 1) {
    const slot = random.nextInt(64);
    const weight = random.nextInt(4) === 0 ? 0 : 1 + random.nextInt(20);
    while (reference.length <= slot) reference.push(0);
    index.setWeight(slot, weight);
    reference[slot] = weight;

    const total = reference.reduce((sum, w) => sum + w, 0);
    assert.equal(index.totalWeight, total, `step ${step}: total`);

    const prefix = reference.slice(0, slot).reduce((sum, w) => sum + w, 0);
    assert.equal(index.prefix(slot), prefix, `step ${step}: prefix(${slot})`);

    // A handful of random positions must resolve to the reference slot.
    for (let probe = 0; probe < 3 && total > 0; probe += 1) {
      const target = random.nextInt(total);
      let running = 0;
      let expected = -1;
      for (let i = 0; i < reference.length; i += 1) {
        running += reference[i]!;
        if (target < running) {
          expected = i;
          break;
        }
      }
      assert.equal(index.find(target), expected, `step ${step}: find(${target})`);
    }
  }
});

test("WeightIndex handles a slot beyond the initial power-of-two capacity", () => {
  const index = new WeightIndex(4);
  index.setWeight(0, 1);
  index.setWeight(100, 7); // forces growth well past capacity 4
  assert.equal(index.totalWeight, 8);
  assert.equal(index.prefix(100), 1);
  assert.equal(index.find(0), 0);
  assert.equal(index.find(1), 100);
  assert.equal(index.find(7), 100);
});

test("WeightIndex zeroing a slot removes it from the sample space", () => {
  const index = new WeightIndex();
  index.setWeight(0, 3);
  index.setWeight(1, 2);
  index.setWeight(2, 4);
  index.setWeight(1, 0);
  assert.equal(index.totalWeight, 7);
  assert.equal(index.find(0), 0);
  assert.equal(index.find(2), 0);
  assert.equal(index.find(3), 2);
  assert.equal(index.find(6), 2);
  assert.equal(index.weightOf(1), 0);
});
