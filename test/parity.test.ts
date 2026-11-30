import { test } from "node:test";
import assert from "node:assert/strict";

import { matchesExpr } from "../src/interpreter.ts";
import { SubscriptionRouter } from "../src/router.ts";
import type { Expr } from "../src/types.ts";

/** Order has an open line for product A with quantity >= 5. */
const nested: Expr = {
  op: "some",
  path: ["orders"],
  children: [
    { op: "eq", path: ["status"], value: "open" },
    {
      op: "some",
      path: ["lines"],
      children: [
        { op: "eq", path: ["sku"], value: "A" },
        { op: "range", path: ["qty"], min: 5, max: null },
      ],
    },
  ],
};

test("nested quantifiers use the same element at every level", () => {
  const bothInOneOrder = {
    orders: [
      { status: "open", lines: [{ sku: "A", qty: 1 }] },
      { status: "closed", lines: [{ sku: "A", qty: 9 }] },
      { status: "open", lines: [{ sku: "B", qty: 9 }, { sku: "A", qty: 5 }] },
    ],
  };
  assert.equal(matchesExpr(nested, bothInOneOrder), true);

  // \"open\" and the qualifying line live in different orders: no match.
  const splitAcrossOrders = {
    orders: [
      { status: "open", lines: [{ sku: "A", qty: 1 }, { sku: "B", qty: 8 }] },
      { status: "closed", lines: [{ sku: "A", qty: 9 }] },
    ],
  };
  assert.equal(matchesExpr(nested, splitAcrossOrders), false);

  const router = new SubscriptionRouter();
  router.add("nested", nested);
  assert.deepEqual(router.match(bothInOneOrder), ["nested"]);
  assert.deepEqual(router.match(splitAcrossOrders), []);
});

test("exists is truthy for present objects and arrays, like the interpreter", () => {
  const router = new SubscriptionRouter();
  router.add("meta", { op: "exists", path: ["meta"] });
  const cases: unknown[] = [{}, { meta: null }, { meta: 0 }, { meta: { a: 1 } }, { meta: [1, 2] }];
  for (const event of cases) {
    assert.equal(
      router.match(event).includes("meta"),
      matchesExpr({ op: "exists", path: ["meta"] }, event),
      JSON.stringify(event),
    );
  }
});

test("empty group needs at least one object element, like an empty and", () => {
  const empty: Expr = { op: "some", path: ["items"], children: [] };
  assert.equal(matchesExpr(empty, { items: [{ sku: "A" }] }), true);
  assert.equal(matchesExpr(empty, { items: [] }), false);
  assert.equal(matchesExpr(empty, { items: [null, 1] }), false);
  assert.equal(matchesExpr(empty, {}), false);

  const router = new SubscriptionRouter();
  router.add("empty", empty);
  for (const event of [{ items: [{ sku: "A" }] }, { items: [] }, { items: [null] }, {}]) {
    assert.equal(router.match(event).includes("empty"), matchesExpr(empty, event));
  }
});

test("a non-array value at the path never matches", () => {
  const cond: Expr = {
    op: "some",
    path: ["items"],
    children: [{ op: "eq", path: ["sku"], value: "A" }],
  };
  assert.equal(matchesExpr(cond, { items: { sku: "A" } }), false);
  assert.equal(matchesExpr(cond, { items: "A" }), false);
  const router = new SubscriptionRouter();
  router.add("c", cond);
  assert.deepEqual(router.match({ items: { sku: "A" } }), []);
});

/* Deterministic PRNG so failures are reproducible. */
const makeRandom = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) % 0x100000000;
  return seed / 0x100000000;
};

const pick = <T,>(rng: () => number, values: readonly T[]): T =>
  values[Math.floor(rng() * values.length)]!;

const randomEvent = (rng: () => number): unknown => {
  const roll = rng();
  if (roll < 0.1) return {};
  if (roll < 0.2) return { items: null };
  if (roll < 0.3) return { items: "nope" };
  const size = Math.floor(rng() * 5);
  const items: unknown[] = [];
  for (let i = 0; i < size; i += 1) {
    if (rng() < 0.2) {
      items.push(pick(rng, [null, 7, "A", true]));
      continue;
    }
    const element: Record<string, unknown> = {};
    if (rng() < 0.8) element.sku = pick(rng, ["A", "B", "a", 1]);
    if (rng() < 0.8) element.qty = pick(rng, [0, 1, 4, 5, 8, 12, 4.5, "8"]);
    items.push(element);
  }
  const event: Record<string, unknown> = { items };
  if (rng() < 0.5) event.region = pick(rng, ["east", "west"]);
  return event;
};

test("indexed hits equal interpreter hits over randomized events", () => {
  const rng = makeRandom(191);
  const conditions: Record<string, Expr> = {
    a5: {
      op: "some",
      path: ["items"],
      children: [
        { op: "eq", path: ["sku"], value: "A" },
        { op: "range", path: ["qty"], min: 5, max: null },
      ],
    },
    bAny: { op: "some", path: ["items"], children: [{ op: "eq", path: ["sku"], value: "B" }] },
    a5East: {
      op: "and",
      children: [
        {
          op: "some",
          path: ["items"],
          children: [
            { op: "eq", path: ["sku"], value: "A" },
            { op: "range", path: ["qty"], min: 5, max: null },
          ],
        },
        { op: "eq", path: ["region"], value: "east" },
      ],
    },
    notA5: {
      op: "not",
      child: {
        op: "some",
        path: ["items"],
        children: [
          { op: "eq", path: ["sku"], value: "A" },
          { op: "range", path: ["qty"], min: 5, max: null },
        ],
      },
    },
  };

  const router = new SubscriptionRouter();
  for (const [id, expr] of Object.entries(conditions)) router.add(id, expr);

  for (let i = 0; i < 500; i += 1) {
    const event = randomEvent(rng);
    const expected = Object.keys(conditions)
      .filter((id) => matchesExpr(conditions[id]!, event))
      .sort();
    assert.deepEqual(router.match(event).sort(), expected, `event ${JSON.stringify(event)}`);
  }
});

test("repeated add/remove cycles reclaim interned node slots", () => {
  const router = new SubscriptionRouter();
  const cond: Expr = {
    op: "some",
    path: ["items"],
    children: [
      { op: "eq", path: ["sku"], value: "A" },
      { op: "range", path: ["qty"], min: 5, max: null },
    ],
  };
  for (let i = 0; i < 100; i += 1) {
    router.add("a", cond);
    router.add("b", { op: "and", children: [cond, { op: "eq", path: ["region"], value: "east" }] });
    router.remove("a");
    router.remove("b");
  }
  assert.equal(router.size, 0);
  assert.equal(router.graph.size, 0);
  assert.deepEqual(router.indexedPaths(), []);

  // Storage is still functional after the churn.
  router.add("z", cond);
  assert.deepEqual(router.match({ items: [{ sku: "A", qty: 5 }] }), ["z"]);
});

test("shared child stays live while any parent survives", () => {
  const router = new SubscriptionRouter();
  const shared: Expr = { op: "eq", path: ["region"], value: "east" };
  router.add("and", { op: "and", children: [shared, { op: "exists", path: ["items"] }] });
  router.add("or", { op: "or", children: [shared, { op: "exists", path: ["other"] }] });

  assert.equal(router.remove("and"), true);
  // "or" still reaches the shared eq atom, so the region index must remain.
  assert.ok(router.indexedPaths().includes(JSON.stringify(["region"])));
  assert.deepEqual(router.match({ region: "east" }), ["or"]);
  assert.deepEqual(router.match({ region: "west" }), []);

  router.remove("or");
  assert.deepEqual(router.indexedPaths(), []);
});

test("interleaved add/remove/match keeps router consistent", () => {
  const rng = makeRandom(4242);
  const expressions: Expr[] = [
    { op: "eq", path: ["region"], value: "east" },
    {
      op: "some",
      path: ["items"],
      children: [
        { op: "eq", path: ["sku"], value: "A" },
        { op: "range", path: ["qty"], min: 5, max: null },
      ],
    },
    { op: "exists", path: ["items"] },
  ];

  const router = new SubscriptionRouter();
  const live = new Map<string, Expr>();

  for (let step = 0; step < 300; step += 1) {
    const roll = rng();
    if (roll < 0.4) {
      const id = `s${Math.floor(rng() * 8)}`;
      if (!live.has(id)) {
        const expr = expressions[Math.floor(rng() * expressions.length)]!;
        router.add(id, expr);
        live.set(id, expr);
      }
    } else if (roll < 0.7) {
      const id = `s${Math.floor(rng() * 8)}`;
      if (live.has(id)) {
        assert.equal(router.remove(id), true);
        live.delete(id);
      }
    } else {
      const event = randomEvent(rng);
      const expected = [...live.entries()]
        .filter(([, expr]) => matchesExpr(expr, event))
        .map(([id]) => id)
        .sort();
      assert.deepEqual(router.match(event).sort(), expected, `event ${JSON.stringify(event)}`);
    }
  }

  assert.equal(router.size, live.size);
  for (const id of live.keys()) assert.equal(router.has(id), true);
  for (const id of live.keys()) router.remove(id);
  assert.equal(router.size, 0);
  assert.deepEqual(router.indexedPaths(), []);
});
