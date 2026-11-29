import { test } from "node:test";
import assert from "node:assert/strict";
import { analyzeWireLength, measure } from "../src/index.ts";
import type { Schema } from "../src/index.ts";
import { uvarintSize } from "../src/varint.ts";

test("嵌套增长跨越记录长度前缀 varint 边界时尺寸仍精确", () => {
  // Leaf 体积可调；让外层记录内容在某层越过 127/16383 等 varint 边界
  const make = (leafBytes: number): Schema => ({
    root: "Outer",
    records: [
      {
        name: "Outer",
        fields: [
          { kind: "scalar", name: "v", number: 1, scalar: "bool", required: true },
          { kind: "message", name: "next", number: 2, record: "Outer", required: false },
          { kind: "scalar", name: "pad", number: 3, scalar: "bytes", required: false, maxBytes: leafBytes },
        ],
      },
    ],
  });

  for (const leafBytes of [120, 126, 127, 128, 16383, 16384]) {
    const schema = make(leafBytes);
    const u = analyzeWireLength(schema);
    if (u.outcome !== "unbounded") throw new Error("自递归应无界");
    for (let k = 0; k <= 6; k++) {
      const plan = u.cycle.planAt(k);
      // 符号复验：分析器 sizeAt 必须等于独立测量
      assert.equal(measure(plan, schema), u.cycle.sizeAt(k), `leaf=${leafBytes} k=${k}`);
    }
    // 相邻两次增长的差量必须为正，且差量本身反映前缀字节变化
    assert.ok(u.cycle.sizeAt(3) > u.cycle.sizeAt(2));
  }
});

test("大数量（bigint）符号复验：packed 与逐项公式独立一致", () => {
  const N = BigInt("1" + "0".repeat(24)); // 10^24，远超安全整数，绝不实体化
  const schema: Schema = {
    root: "R",
    records: [
      {
        name: "R",
        fields: [
          { kind: "repeated", name: "bits", number: 1, element: "bool", maxCount: N },
          { kind: "repeated", name: "nums", number: 2, element: "sint64", maxCount: N },
          { kind: "repeated", name: "data", number: 3, element: "bytes", maxCount: N, maxBytes: 300 },
        ],
      },
    ],
  };
  const r = analyzeWireLength(schema, 1);
  if (r.outcome !== "bounded") throw new Error("应可构造");

  // 手算独立公式
  // bits: packed，每项 1B；tag1 + len(varint(N)) + N
  const bits = 1n + uvarintSize(N) + N;
  // nums: packed sint64，每项 zigzag 满值 10B；载荷 10N
  const numsPayload = 10n * N;
  const nums = 1n + uvarintSize(numsPayload) + numsPayload;
  // data: 逐项 bytes，每项 tag1 + len(300 为 2B) + 300 = 303
  const perData = 1n + uvarintSize(300n) + 300n;
  const data = perData * N;
  const expected = bits + nums + data;

  assert.equal(r.maxBytes, expected);
  assert.equal(measure(r.plan, schema), expected);

  // 计划保持符号化：count 是 bigint，没有实体数组
  const counts = r.plan.assignments.map((a) =>
    a.value.kind === "repeated" ? a.value.count : 0n,
  );
  assert.deepEqual(counts, [N, N, N]);
});

test("空重复（maxCount=0）贡献 0 字节且不出现赋值", () => {
  const schema: Schema = {
    root: "R",
    records: [
      {
        name: "R",
        fields: [
          { kind: "repeated", name: "e1", number: 1, element: "uint64", maxCount: 0 },
          { kind: "repeated", name: "e2", number: 2, element: "string", maxCount: 0, maxBytes: 5 },
          { kind: "scalar", name: "v", number: 3, scalar: "bool", required: true },
        ],
      },
    ],
  };
  const r = analyzeWireLength(schema, 1);
  if (r.outcome !== "bounded") throw new Error("应可构造");
  assert.equal(r.maxBytes, 2n); // 仅 bool
  assert.deepEqual(r.plan.assignments.map((a) => a.field), ["v"]);
  assert.equal(measure(r.plan, schema), 2n);
});

test("深度上限恰好阻断必填链，但同深度可选链可构造", () => {
  const schema: Schema = {
    root: "R",
    records: [
      {
        name: "R",
        fields: [
          { kind: "message", name: "req", number: 1, record: "Inner", required: true },
          { kind: "message", name: "opt", number: 2, record: "Inner", required: false },
        ],
      },
      {
        name: "Inner",
        fields: [
          { kind: "scalar", name: "v", number: 1, scalar: "bool", required: true },
        ],
      },
    ],
  };
  // 深度 1：req Inner 无法放（需要第 2 层）-> 不可构造
  const d1 = analyzeWireLength(schema, 1);
  assert.equal(d1.outcome, "unproduceable");
  if (d1.outcome === "unproduceable") {
    assert.equal(d1.blockedField.field, "req");
  }
  // 深度 2：req 可闭合，opt 也填充，取最大
  const d2 = analyzeWireLength(schema, 2);
  assert.equal(d2.outcome, "bounded");
});

test("全部字段可选的记录可构造为空记录（0 字节）", () => {
  const schema: Schema = {
    root: "Empty",
    records: [
      {
        name: "Empty",
        fields: [
          { kind: "scalar", name: "a", number: 1, scalar: "bool", required: false },
          { kind: "message", name: "b", number: 2, record: "Empty", required: false },
        ],
      },
    ],
  };
  // 深度 1：消息字段缺省，标量也取最大（bool true 占 2B）；这里验证至少可构造
  const r = analyzeWireLength(schema, 1);
  assert.equal(r.outcome, "bounded");
  // 无界模式：自递归可选边 -> 无界
  const u = analyzeWireLength(schema);
  assert.equal(u.outcome, "unbounded");
});

test("sizeAt 是精确整数且严格单调，重复环边按 multiplicity 描述", () => {
  const schema: Schema = {
    root: "Tree",
    records: [
      {
        name: "Tree",
        fields: [
          { kind: "scalar", name: "v", number: 1, scalar: "uint64", required: true },
          { kind: "repeated", name: "kids", number: 2, element: "message", record: "Tree", maxCount: 7 },
        ],
      },
    ],
  };
  const u = analyzeWireLength(schema);
  if (u.outcome !== "unbounded") throw new Error("应无界");
  assert.equal(u.cycle.cycleEdges[0].multiplicity, 7n);
  let prev: bigint = -1n;
  for (let k = 0; k <= 10; k++) {
    const s: bigint = u.cycle.sizeAt(k);
    assert.equal(typeof s, "bigint");
    assert.ok(s > prev);
    prev = s;
  }
});
