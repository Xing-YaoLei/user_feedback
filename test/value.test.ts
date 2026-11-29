import test from "node:test";
import assert from "node:assert/strict";

import { canonicalEncode, sameValue, valueIdFor } from "../src/value.ts";
import { color, deepCombo } from "./fixtures.ts";

test("canonical encoding is key-order independent", () => {
  assert.equal(
    canonicalEncode({ a: 1, b: [true, "x"] }),
    canonicalEncode({ b: [true, "x"], a: 1 }),
  );
  assert.equal(canonicalEncode({ a: 1n }), canonicalEncode({ a: 1n }));
});

test("distinguishable values never collide in canonical form", () => {
  const samples: unknown[] = [
    null, true, false, 0, 1, -1, 0.5, 1n, "", "0", "a", [], [0], [0, 0],
    {}, { a: 0 }, { a: 0, b: 0 }, { a: "0" }, new Date(0), new Date(1),
    [[[]]], { a: [] }, color, deepCombo,
  ];
  const seen = new Map<string, number>();
  samples.forEach((sample, index) => {
    const encoded = canonicalEncode(sample);
    assert.equal(seen.has(encoded), false, `duplicate encoding at index ${index}`);
    seen.set(encoded, index);
  });
});

test("value equality distinguishes types and normalises -0", () => {
  assert.equal(sameValue({ x: 1 }, { x: 1 }), true);
  assert.equal(sameValue({ x: 1 }, { x: "1" }), false);
  assert.equal(sameValue(1, 1n), false);
  assert.equal(sameValue(-0, 0), true);
  assert.equal(sameValue([1, 2], [1, 2]), true);
  assert.equal(sameValue([1, 2], [2, 1]), false);
  assert.equal(sameValue(new Date(5), new Date(5)), true);
});

test("unsupported and hostile payloads are rejected", () => {
  const bad: unknown[] = [
    undefined,
    NaN,
    Infinity,
    () => 1,
    Symbol("s"),
    new Map(),
    new Set(),
    { nested: undefined },
    { f: () => 1 },
    new (class Point { x = 1; })(),
  ];
  for (const value of bad) {
    assert.throws(() => canonicalEncode(value), undefined, `accepted ${String(value)}`);
  }
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.throws(() => canonicalEncode(cyclic), /cyclic/);
  assert.throws(() => canonicalEncode([1, , 3] as unknown[]), /sparse|hole/);
});

test("value ids are bound to the instance id", () => {
  const canonical = canonicalEncode({ amount: 10 });
  const a = valueIdFor({ source: "alice", seq: 0 }, canonical);
  const b = valueIdFor({ source: "alice", seq: 1 }, canonical);
  const c = valueIdFor({ source: "bob", seq: 0 }, canonical);
  assert.equal(a, valueIdFor({ source: "alice", seq: 0 }, canonical), "stable for one instance");
  assert.equal(new Set([a, b, c]).size, 3, "same payload, different instances");
  assert.match(a, /^[0-9a-f]{64}$/);
});

test("canonical encoding stops at its length budget", () => {
  const big = { payload: "x".repeat(5000) };
  assert.throws(() => canonicalEncode(big, 256), /exceeds 256/);
  assert.ok(canonicalEncode(big, 8192).length > 5000);
});
