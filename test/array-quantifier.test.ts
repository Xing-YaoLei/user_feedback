import { test } from "node:test";
import assert from "node:assert/strict";

import { matchesExpr } from "../src/interpreter.ts";
import { FieldIndices } from "../src/index/field-indices.ts";
import { SubscriptionRouter } from "../src/router.ts";
import type { Expr } from "../src/types.ts";

/** Product A with quantity >= 5 inside one item element. */
const aFive: Expr = {
  op: "some",
  path: ["items"],
  children: [
    { op: "eq", path: ["sku"], value: "A" },
    { op: "range", path: ["qty"], min: 5, max: null },
  ],
};

const splitEvent = {
  items: [
    { sku: "A", qty: 1 },
    { sku: "B", qty: 8 },
  ],
};

const hitEvent = {
  items: [
    { sku: "A", qty: 1 },
    { sku: "B", qty: 8 },
    { sku: "A", qty: 5 },
  ],
};

test("baseline predicate still interprets", () => {
  assert.equal(matchesExpr({ op: "eq", path: ["region"], value: "east" }, { region: "east" }), true);
});

test("conditions on different elements do not combine", () => {
  assert.equal(matchesExpr(aFive, splitEvent), false);
});

test("a single element satisfying both conditions matches exactly once", () => {
  const router = new SubscriptionRouter();
  router.add("a-five", aFive);
  assert.deepEqual(router.match(splitEvent), []);
  assert.deepEqual(router.match(hitEvent), ["a-five"]);
  // Repeated matching stays a single hit, never duplicated per element.
  assert.deepEqual(router.match(hitEvent), ["a-five"]);
});

test("interpreter and router agree across array edge cases", () => {
  const cases: unknown[] = [
    {},
    { items: null },
    { items: [] },
    { items: "not-an-array" },
    { items: [null, 1, "A", true] },
    { items: [{ qty: 5 }] },
    { items: [{ sku: "A" }] },
    { items: [{ sku: "A", qty: "5" }] },
    { items: [{ sku: "A", qty: 4.5 }] },
    { items: [{ sku: "a", qty: 5 }] },
    { items: [{ sku: "A", qty: 4 }] },
    { items: [{ sku: "A", qty: 5 }] },
    { items: [{ sku: "A", qty: 9 }, { sku: "A", qty: 2 }] },
    { items: [{ sku: "B", qty: 8 }, { sku: "A", qty: 1 }] },
    { items: [{ sku: "A", qty: 1 }, { sku: "B", qty: 8 }] },
    splitEvent,
    hitEvent,
  ];
  const router = new SubscriptionRouter();
  router.add("a-five", aFive);
  for (const event of cases) {
    assert.equal(
      router.match(event).includes("a-five"),
      matchesExpr(aFive, event),
      `parity failed for ${JSON.stringify(event)}`,
    );
  }
  assert.equal(matchesExpr(aFive, { items: [] }), false);
  assert.equal(matchesExpr(aFive, {}), false);
  assert.equal(matchesExpr(aFive, { items: null }), false);
  assert.equal(matchesExpr(aFive, { items: [null, 1, "A", true] }), false);
});

test("quantifier composes with existing boolean operators", () => {
  const expr: Expr = {
    op: "and",
    children: [
      aFive,
      { op: "eq", path: ["region"], value: "east" },
      { op: "not", child: { op: "exists", path: ["cancelled"] } },
    ],
  };
  const base = { region: "east", items: [{ sku: "A", qty: 5 }] };
  assert.equal(matchesExpr(expr, base), true);
  assert.equal(matchesExpr(expr, { ...base, cancelled: true }), false);
  assert.equal(matchesExpr(expr, { ...base, region: "west" }), false);

  const router = new SubscriptionRouter();
  router.add("combo", expr);
  assert.deepEqual(router.match(base), ["combo"]);
  assert.deepEqual(router.match({ ...base, cancelled: true }), []);
});

test("removing one subscription keeps a shared array condition live", () => {
  const router = new SubscriptionRouter();
  const shared: Expr = {
    op: "some",
    path: ["items"],
    children: [
      { op: "eq", path: ["sku"], value: "A" },
      { op: "range", path: ["qty"], min: 5, max: null },
    ],
  };
  const withRegion: Expr = {
    op: "and",
    children: [shared, { op: "eq", path: ["region"], value: "east" }],
  };
  const withOther: Expr = {
    op: "and",
    children: [shared, { op: "eq", path: ["region"], value: "west" }],
  };
  router.add("east", withRegion);
  router.add("west", withOther);
  router.add("plain", shared);

  const eastHit = { region: "east", items: [{ sku: "A", qty: 5 }] };
  const westHit = { region: "west", items: [{ sku: "A", qty: 6 }] };
  assert.deepEqual(router.match(eastHit).sort(), ["east", "plain"]);
  assert.deepEqual(router.match(westHit).sort(), ["plain", "west"]);

  // Drop one sharer; the two survivors still share the same indexed group.
  assert.equal(router.remove("east"), true);
  assert.deepEqual(router.match(eastHit), ["plain"]);
  assert.deepEqual(router.match(westHit).sort(), ["plain", "west"]);

  // Drop another; only the standalone subscription remains.
  assert.equal(router.remove("west"), true);
  assert.deepEqual(router.match(eastHit), ["plain"]);
  assert.deepEqual(router.match(westHit), ["plain"]);

  // All gone: the array path's index is released.
  assert.equal(router.remove("plain"), true);
  assert.equal(router.size, 0);
  assert.deepEqual(router.indexedPaths(), []);
  assert.deepEqual(router.match(hitEvent), []);
});

test("router matches interpreter for mixed expressions after removals", () => {
  const router = new SubscriptionRouter();
  const exprs: Record<string, Expr> = {
    a5: aFive,
    region: { op: "eq", path: ["region"], value: "east" },
    range: { op: "range", path: ["qty"], min: 3, max: 10 },
    prefix: { op: "prefix", path: ["sku"], prefix: "A" },
    exists: { op: "exists", path: ["items"] },
    either: { op: "or", children: [aFive, { op: "eq", path: ["region"], value: "west" }] },
  };
  for (const [id, expr] of Object.entries(exprs)) router.add(id, expr);
  router.remove("region");
  router.remove("exists");

  const events: unknown[] = [
    {},
    splitEvent,
    hitEvent,
    { region: "west", qty: 5, sku: "A1", items: [{ sku: "A", qty: 5 }] },
    { qty: 2.5, sku: "B", items: [] },
  ];
  for (const event of events) {
    const expected = Object.keys(exprs)
      .filter((id) => router.has(id))
      .filter((id) => matchesExpr(exprs[id]!, event));
    assert.deepEqual(router.match(event).sort(), expected.sort(), JSON.stringify(event));
  }
});

test("FieldIndices registers and removes an array group exactly", () => {
  const indices = new FieldIndices();
  indices.add(1, { op: "some", path: ["items"], children: [aFive.children[0]!, aFive.children[1]!] });
  assert.equal(indices.atomCount, 1);
  assert.equal(indices.arrays.size, 1);
  assert.equal(indices.arrays.has(JSON.stringify(["items"]), 1), true);

  const candidates = new Set<number>();
  assert.equal(indices.arrays.queryPath(JSON.stringify(["items"]), hitEvent, candidates), 1);
  assert.deepEqual([...candidates], [1]);

  const miss = new Set<number>();
  indices.arrays.queryPath(JSON.stringify(["items"]), splitEvent, miss);
  assert.deepEqual([...miss], []);

  assert.equal(indices.remove(1), true);
  assert.equal(indices.remove(1), false);
  assert.equal(indices.atomCount, 0);
  assert.equal(indices.arrays.size, 0);
});

test("array op aliases share one canonical index entry", () => {
  const router = new SubscriptionRouter();
  const children = aFive.children;
  router.add("some", { op: "some", path: ["items"], children });
  router.add("elem", { op: "elemMatch", path: ["items"], children });
  router.add("arr", { op: "arraySome", path: ["items"], children });

  assert.equal(router.graph.fields.size, 1);
  const indices = router.graph.fields.get(JSON.stringify(["items"]))!;
  assert.equal(indices.atomCount, 1);
  assert.deepEqual(router.match(hitEvent).sort(), ["arr", "elem", "some"]);

  router.remove("some");
  router.remove("elem");
  assert.deepEqual(router.match(hitEvent), ["arr"]);
});
