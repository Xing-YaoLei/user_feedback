import { test } from "node:test";
import assert from "node:assert/strict";
import { analyzeWireLength, encode, measure } from "../src/index.ts";
import type { RecordPlan, Schema } from "../src/index.ts";

function assertPlanAttains(plan: RecordPlan, schema: Schema, expected: bigint): void {
  assert.equal(measure(plan, schema), expected);
  assert.equal(BigInt(encode(plan).length), expected);
}

test("增长环带前缀路径：根经可选记录到达环，prefix 非空", () => {
  const schema: Schema = {
    root: "Root",
    records: [
      {
        name: "Root",
        fields: [
          { kind: "scalar", name: "tag", number: 1, scalar: "bool", required: true },
          { kind: "message", name: "box", number: 2, record: "Box", required: false },
        ],
      },
      {
        name: "Box",
        fields: [
          { kind: "scalar", name: "n", number: 1, scalar: "uint64", required: true },
          { kind: "message", name: "self", number: 2, record: "Box", required: false },
        ],
      },
    ],
  };
  const u = analyzeWireLength(schema);
  assert.equal(u.outcome, "unbounded");
  if (u.outcome !== "unbounded") return;
  assert.deepEqual(u.cycle.prefix, ["Root"]);
  assert.deepEqual(u.cycle.records, ["Box"]);
  for (let k = 0; k <= 4; k++) {
    const p: RecordPlan = u.cycle.planAt(k);
    assertPlanAttains(p, schema, u.cycle.sizeAt(k));
    // 根记录是 Root，环在其下
    assert.equal(p.record, "Root");
  }
  assert.ok(u.cycle.sizeAt(2) > u.cycle.sizeAt(1));
});

test("重复记录边作为增长环：每环 multiplicity = maxCount，计划用 count=1 拼接", () => {
  const schema: Schema = {
    root: "Tree",
    records: [
      {
        name: "Tree",
        fields: [
          { kind: "scalar", name: "v", number: 1, scalar: "bool", required: true },
          { kind: "repeated", name: "kids", number: 2, element: "message", record: "Tree", maxCount: 3 },
        ],
      },
    ],
  };
  const u = analyzeWireLength(schema);
  assert.equal(u.outcome, "unbounded");
  if (u.outcome !== "unbounded") return;
  assert.equal(u.cycle.cycleEdges[0].edge, "repeated-message");
  assert.equal(u.cycle.cycleEdges[0].multiplicity, 3n);
  // planAt 拼接时每条环边按 multiplicity（= maxCount）放满元素
  const p1 = u.cycle.planAt(1);
  const rep = p1.assignments.find((a) => a.field === "kids")!.value;
  assert.equal(rep.kind, "repeated");
  if (rep.kind === "repeated") {
    assert.equal(rep.count, 3n);
    assert.ok(rep.itemPlan !== undefined);
  }
  assertPlanAttains(p1, schema, u.cycle.sizeAt(1));
});

test("终止构造保留所有非环字段的最大形态", () => {
  const schema: Schema = {
    root: "Node",
    records: [
      {
        name: "Node",
        fields: [
          { kind: "scalar", name: "v", number: 1, scalar: "uint64", required: true },
          { kind: "scalar", name: "s", number: 3, scalar: "string", required: false, maxBytes: 20 },
          {
            kind: "oneof",
            name: "next",
            options: [{ name: "child", number: 2, type: "message", record: "Node" }],
          },
        ],
      },
    ],
  };
  const u = analyzeWireLength(schema);
  if (u.outcome !== "unbounded") throw new Error("应无界");
  // 终止构造 = uint64(11) + string(tag1+len1+20=22) = 33，环边留空
  assert.equal(u.baseSize, 33n);
  const term = u.cycle.terminatingPlans[0];
  const fields = term.assignments.map((a) => a.field).sort();
  assert.deepEqual(fields, ["s", "v"]); // 不含 next
  assertPlanAttains(u.cycle.planAt(0), schema, 33n);
});

test("环上节点的侧枝记录字段在终止构造中仍被最大化", () => {
  const schema: Schema = {
    root: "Loop",
    records: [
      {
        name: "Loop",
        fields: [
          { kind: "message", name: "self", number: 1, record: "Loop", required: false },
          { kind: "message", name: "leaf", number: 2, record: "Leaf", required: false },
        ],
      },
      {
        name: "Leaf",
        fields: [
          { kind: "scalar", name: "x", number: 1, scalar: "bool", required: true },
        ],
      },
    ],
  };
  const u = analyzeWireLength(schema);
  if (u.outcome !== "unbounded") throw new Error("应无界");
  // 终止构造：self 留空，leaf 被填充（Leaf=2，外层 tag1+len1+2=4）
  const term = u.cycle.terminatingPlans[0];
  assert.ok(term.assignments.some((a) => a.field === "leaf"));
  assert.ok(!term.assignments.some((a) => a.field === "self"));
  assertPlanAttains(u.cycle.planAt(0), schema, u.baseSize);
});

test("oneof 环边与同记录内更大标量选项共存时，终止/增长取值正确", () => {
  const schema: Schema = {
    root: "N",
    records: [
      {
        name: "N",
        fields: [
          {
            kind: "oneof",
            name: "pick",
            options: [
              { name: "child", number: 1, type: "message", record: "N" },
              { name: "text", number: 2, type: "string", maxBytes: 100 },
            ],
          },
        ],
      },
    ],
  };
  const u = analyzeWireLength(schema);
  if (u.outcome !== "unbounded") throw new Error("应无界");
  // 终止构造：child 被环策略压掉，回退到 text：
  // tag(#2,wire2)=18 单字节 + len(100 为 1B 前缀) + 100 = 102
  assert.equal(u.baseSize, 102n);
  assertPlanAttains(u.cycle.planAt(0), schema, 102n);
  // 增长一次后 child 分支可承载子记录，线长超过纯标量
  assert.ok(u.cycle.sizeAt(1) > 102n);
  assertPlanAttains(u.cycle.planAt(1), schema, u.cycle.sizeAt(1));
});

test("有限 DAG 的全局最大值与足够深的有界分析一致", () => {
  const schema: Schema = {
    root: "R",
    records: [
      {
        name: "R",
        fields: [
          { kind: "message", name: "a", number: 1, record: "A", required: false },
          { kind: "message", name: "b", number: 2, record: "B", required: false },
        ],
      },
      {
        name: "A",
        fields: [{ kind: "scalar", name: "x", number: 1, scalar: "uint64", required: true }],
      },
      {
        name: "B",
        fields: [{ kind: "scalar", name: "y", number: 1, scalar: "bool", required: true }],
      },
    ],
  };
  const unbounded = analyzeWireLength(schema);
  const bounded = analyzeWireLength(schema, 10);
  if (unbounded.outcome !== "bounded" || bounded.outcome !== "bounded") throw new Error("都应有界");
  assert.equal(unbounded.maxBytes, bounded.maxBytes);
  assertPlanAttains(bounded.plan, schema, bounded.maxBytes);
});

function deepestOf(plan: RecordPlan, depth: number): number {
  let max = depth;
  for (const a of plan.assignments) {
    const v = a.value;
    if (v.kind === "record") max = Math.max(max, deepestOf(v, depth + 1));
    if (v.kind === "repeated" && v.itemPlan) max = Math.max(max, deepestOf(v.itemPlan, depth + 1));
  }
  return max;
}

test("不变量：无界 planAt(k) 与同嵌套深度的有界最大值逐点相等（自环/多节点环/重复边）", () => {
  const schemas: Record<string, Schema> = {
    oneofSelf: {
      root: "Node",
      records: [
        {
          name: "Node",
          fields: [
            { kind: "scalar", name: "v", number: 1, scalar: "uint64", required: true },
            {
              kind: "oneof",
              name: "next",
              options: [{ name: "c", number: 2, type: "message", record: "Node" }],
            },
          ],
        },
      ],
    },
    mutual: {
      root: "A",
      records: [
        {
          name: "A",
          fields: [
            { kind: "scalar", name: "x", number: 1, scalar: "uint64", required: true },
            { kind: "message", name: "b", number: 2, record: "B", required: false },
          ],
        },
        {
          name: "B",
          fields: [
            { kind: "scalar", name: "y", number: 1, scalar: "bool", required: true },
            { kind: "message", name: "a", number: 2, record: "A", required: false },
          ],
        },
      ],
    },
    repeatedSelf: {
      root: "Tree",
      records: [
        {
          name: "Tree",
          fields: [
            { kind: "scalar", name: "v", number: 1, scalar: "bool", required: true },
            { kind: "repeated", name: "kids", number: 2, element: "message", record: "Tree", maxCount: 3 },
          ],
        },
      ],
    },
    prefixed: {
      root: "Root",
      records: [
        {
          name: "Root",
          fields: [
            { kind: "scalar", name: "tag", number: 1, scalar: "bool", required: true },
            { kind: "message", name: "box", number: 2, record: "Box", required: false },
          ],
        },
        {
          name: "Box",
          fields: [
            { kind: "scalar", name: "n", number: 1, scalar: "uint64", required: true },
            { kind: "repeated", name: "kids", number: 2, element: "message", record: "Box", maxCount: 2 },
          ],
        },
      ],
    },
  };

  for (const [name, schema] of Object.entries(schemas)) {
    const u = analyzeWireLength(schema);
    assert.equal(u.outcome, "unbounded", `${name} 应无界`);
    if (u.outcome !== "unbounded") continue;
    for (const k of [0, 1, 2, 3, 4, 5]) {
      const plan = u.cycle.planAt(k);
      const depth = deepestOf(plan, 1);
      const b = analyzeWireLength(schema, depth);
      assert.equal(b.outcome, "bounded", `${name} k=${k} 深度 ${depth} 应有界`);
      if (b.outcome !== "bounded") continue;
      assert.equal(
        u.cycle.sizeAt(k),
        b.maxBytes,
        `${name} k=${k}：planAt 与有界最大值不一致`,
      );
      assert.equal(measure(plan, schema), b.maxBytes, `${name} k=${k}：独立测量不一致`);
    }
  }
});
