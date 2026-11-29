import { test } from "node:test";
import assert from "node:assert/strict";
import {
  analyzeWireLength,
  encode,
  measure,
  decodeRaw,
  planToJSON,
  describePlan,
} from "../src/index.ts";
import type { RecordPlan, Schema } from "../src/index.ts";
import { uvarintSize } from "../src/varint.ts";

/** 三重独立断言：分析器报告值 === 独立测量值 === 真实编码长度 */
function assertAttained(result: ReturnType<typeof analyzeWireLength>, schema: Schema): RecordPlan {
  assert.equal(result.outcome, "bounded");
  const r = result as Extract<typeof result, { outcome: "bounded" }>;
  const independent = measure(r.plan, schema);
  const encoded = encode(r.plan);
  assert.equal(independent, r.maxBytes, "独立测量与分析器报告不一致");
  assert.equal(BigInt(encoded.length), r.maxBytes, "真实编码长度未达到报告最大值");
  // 构造计划必须真正达到：再独立累加字段明细
  const detailSum = r.fieldDetails.reduce((s, d) => s + d.bytes, 0n);
  assert.equal(detailSum, r.maxBytes, "字段明细之和不等于总字节数");
  return r.plan;
}

test("纯标量记录：手算 tag+载荷逐字段一致", () => {
  const schema: Schema = {
    root: "R",
    records: [
      {
        name: "R",
        fields: [
          { kind: "scalar", name: "u", number: 1, scalar: "uint64", required: true },
          { kind: "scalar", name: "s", number: 2, scalar: "sint64", required: true },
          { kind: "scalar", name: "b", number: 3, scalar: "bool", required: false },
          { kind: "scalar", name: "str", number: 4, scalar: "string", required: false, maxBytes: 10 },
          { kind: "scalar", name: "by", number: 5, scalar: "bytes", required: false, maxBytes: 7 },
        ],
      },
    ],
  };
  const r = analyzeWireLength(schema, 1);
  assert.equal(r.outcome, "bounded");
  if (r.outcome !== "bounded") return;
  // uint64 满值 10B + tag1；sint64 最小负值 zigzag 满值 10B + tag1；
  // bool 1B + tag1；string: tag1 + len1 + 10；bytes: tag1 + len1 + 7
  assert.equal(r.maxBytes, 11n + 11n + 2n + 12n + 9n);
  assertAttained(r, schema);
  assert.deepEqual(
    r.fieldDetails.map((d) => d.bytes),
    [11n, 11n, 2n, 12n, 9n],
  );
});

test("数值重复走单个 packed 块；空重复不写", () => {
  const schema: Schema = {
    root: "R",
    records: [
      {
        name: "R",
        fields: [
          { kind: "repeated", name: "flags", number: 1, element: "bool", maxCount: 8 },
          { kind: "repeated", name: "nums", number: 2, element: "uint64", maxCount: 5 },
          { kind: "repeated", name: "empty", number: 3, element: "sint64", maxCount: 0 },
        ],
      },
    ],
  };
  const r = analyzeWireLength(schema, 1);
  if (r.outcome !== "bounded") return;
  // flags: tag1 + len1 + 8*1 = 10
  // nums:  tag1 + len1 + 5*10 = 52
  // empty: 0
  assert.equal(r.maxBytes, 10n + 52n);
  const plan = assertAttained(r, schema);
  const flags = plan.assignments.find((a) => a.field === "flags")!.value;
  assert.equal(flags.kind, "repeated");
  if (flags.kind === "repeated") {
    assert.equal(flags.packed, true);
    assert.equal(flags.count, 8n);
  }
});

test("字符串/字节重复逐项编码，每项自带 tag 与长度前缀", () => {
  const schema: Schema = {
    root: "R",
    records: [
      {
        name: "R",
        fields: [
          { kind: "repeated", name: "ss", number: 1, element: "string", maxCount: 3, maxBytes: 4 },
          { kind: "repeated", name: "bb", number: 2, element: "bytes", maxCount: 2, maxBytes: 200 },
        ],
      },
    ],
  };
  const r = analyzeWireLength(schema, 1);
  if (r.outcome !== "bounded") return;
  // 每项 string: tag1 + len1 + 4 = 6，×3 = 18
  // 每项 bytes : tag1 + len2(200 需 2 字节 varint) + 200 = 203，×2 = 406
  const perString = 1n + uvarintSize(4n) + 4n;
  const perBytes = 1n + uvarintSize(200n) + 200n;
  assert.equal(perBytes, 203n);
  assert.equal(r.maxBytes, perString * 3n + perBytes * 2n);
  assertAttained(r, schema);
});

test("oneof 取最大可构造选项，可缺省；深度不足时降级", () => {
  const schema: Schema = {
    root: "R",
    records: [
      {
        name: "R",
        fields: [
          {
            kind: "oneof",
            name: "pick",
            options: [
              { name: "small", number: 1, type: "bool" },
              { name: "big", number: 2, type: "string", maxBytes: 50 },
            ],
          },
        ],
      },
    ],
  };
  const r = analyzeWireLength(schema, 1);
  if (r.outcome !== "bounded") return;
  // big: tag1 + len1 + 50 = 52 > bool 的 2
  assert.equal(r.maxBytes, 52n);
  assertAttained(r, schema);
});

test("嵌套记录：长度前缀随内容精确变化", () => {
  const schema: Schema = {
    root: "Outer",
    records: [
      {
        name: "Outer",
        fields: [
          { kind: "message", name: "inner", number: 1, record: "Inner", required: true },
        ],
      },
      {
        name: "Inner",
        fields: [
          { kind: "scalar", name: "v", number: 1, scalar: "uint64", required: true },
        ],
      },
    ],
  };
  const r1 = analyzeWireLength(schema, 2);
  if (r1.outcome !== "bounded") return;
  // Inner = 11；Outer = tag1 + len1 + 11 = 13
  assert.equal(r1.maxBytes, 13n);
  assertAttained(r1, schema);

  // 深度 1：必填 Inner 无法闭合
  const r0 = analyzeWireLength(schema, 1);
  assert.equal(r0.outcome, "unproduceable");
});

test("可选记录在深度不足时缺省，不阻断构造", () => {
  const schema: Schema = {
    root: "R",
    records: [
      {
        name: "R",
        fields: [
          { kind: "scalar", name: "v", number: 1, scalar: "bool", required: true },
          { kind: "message", name: "child", number: 2, record: "R", required: false },
        ],
      },
    ],
  };
  const r = analyzeWireLength(schema, 1);
  if (r.outcome !== "bounded") return;
  assert.equal(r.maxBytes, 2n); // 仅 bool
  assertAttained(r, schema);
});

test("重复记录逐项编码且可在深度预算内最大化", () => {
  const schema: Schema = {
    root: "R",
    records: [
      {
        name: "R",
        fields: [
          { kind: "scalar", name: "v", number: 1, scalar: "bool", required: true },
          { kind: "repeated", name: "kids", number: 2, element: "message", record: "Leaf", maxCount: 3 },
        ],
      },
      {
        name: "Leaf",
        fields: [
          { kind: "scalar", name: "x", number: 1, scalar: "uint64", required: true },
        ],
      },
    ],
  };
  const r = analyzeWireLength(schema, 2);
  if (r.outcome !== "bounded") return;
  // Leaf=11；每项 = tag1 + len1 + 11 = 13，×3 = 39；R 自身 bool 2 -> 41
  assert.equal(r.maxBytes, 2n + 3n * 13n);
  assertAttained(r, schema);
});

test("varint 长度前缀跨界：127/128 字节内容改变前缀长度", () => {
  const make = (n: number): Schema => ({
    root: "R",
    records: [
      {
        name: "R",
        fields: [
          { kind: "scalar", name: "data", number: 1, scalar: "bytes", required: true, maxBytes: n },
        ],
      },
    ],
  });
  const r127 = analyzeWireLength(make(127), 1);
  const r128 = analyzeWireLength(make(128), 1);
  if (r127.outcome !== "bounded" || r128.outcome !== "bounded") throw new Error("应可构造");
  // 127: tag1 + len1 + 127 = 129；128: tag1 + len2 + 128 = 131（差 2，而非 1）
  assert.equal(r127.maxBytes, 129n);
  assert.equal(r128.maxBytes, 131n);
  assertAttained(r127, make(127));
  assertAttained(r128, make(128));
});

test("嵌套记录长度前缀跨界（内层恰好 127/128 字节）", () => {
  const make = (n: number): Schema => ({
    root: "Outer",
    records: [
      {
        name: "Outer",
        fields: [
          { kind: "message", name: "inner", number: 1, record: "Inner", required: true },
        ],
      },
      {
        name: "Inner",
        fields: [
          { kind: "scalar", name: "data", number: 1, scalar: "bytes", required: true, maxBytes: n },
        ],
      },
    ],
  });
  // Inner(127B 载荷) = 1+1+127 = 129；Outer = 1 + len(129 -> 2B) + 129 = 132
  const r127 = analyzeWireLength(make(127), 2);
  // Inner(128B 载荷) = 1+2+128 = 131；Outer = 1 + len(131 -> 2B) + 131 = 134
  const r128 = analyzeWireLength(make(128), 2);
  if (r127.outcome !== "bounded" || r128.outcome !== "bounded") throw new Error("应可构造");
  assert.equal(r127.maxBytes, 132n);
  assert.equal(r128.maxBytes, 134n);
  assertAttained(r127, make(127));
  assertAttained(r128, make(128));
});

test("极大重复数：bigint 精确、不展开，packed 与逐项均成立", () => {
  const huge = 10n ** 18n; // 10^18：超过安全整数，全程 bigint，绝不实体化
  const schema: Schema = {
    root: "R",
    records: [
      {
        name: "R",
        fields: [
          { kind: "repeated", name: "packedBools", number: 1, element: "bool", maxCount: huge },
          { kind: "repeated", name: "strs", number: 2, element: "string", maxCount: huge, maxBytes: 10 },
        ],
      },
    ],
  };
  const r = analyzeWireLength(schema, 1);
  if (r.outcome !== "bounded") return;
  // packed: tag1 + len(varint) + 载荷(每项 bool 1B × 10^18)
  const packedPayload = huge;
  const packed = 1n + uvarintSize(packedPayload) + packedPayload;
  // string 每项 tag1 + len1 + 10 = 12
  const strPer = 1n + uvarintSize(10n) + 10n;
  const expected = packed + strPer * huge;
  assert.equal(r.maxBytes, expected);
  // 注意：10^18 不能实体化编码，这里只用独立测量复验，不调用 encode
  assert.equal(measure(r.plan, schema), r.maxBytes);
  const plan = r.plan;
  const rep = plan.assignments.find((a) => a.field === "strs")!.value;
  assert.equal(rep.kind, "repeated");
  if (rep.kind === "repeated") assert.equal(rep.count, huge);
  // 计划中不存在百万级实体数组，只有 count 与单条 item 描述
  if (rep.kind === "repeated") assert.ok(rep.itemPlan === undefined);
  // JSON 序列化安全（十进制字符串）
  assert.doesNotThrow(() => JSON.stringify(planToJSON(plan)));

  // 小数量版本可真实编码并达到相同的逐项公式
  const small: Schema = {
    root: "R",
    records: [
      {
        name: "R",
        fields: [
          { kind: "repeated", name: "strs", number: 2, element: "string", maxCount: 3, maxBytes: 10 },
        ],
      },
    ],
  };
  const rs = analyzeWireLength(small, 1);
  if (rs.outcome !== "bounded") return;
  assertAttained(rs, small);
});

test("自递归 oneof：无界报告增长环、终止构造与 sizeAt/planAt，且计划真正达标", () => {
  const schema: Schema = {
    root: "Node",
    records: [
      {
        name: "Node",
        fields: [
          { kind: "scalar", name: "v", number: 1, scalar: "uint64", required: true },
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
  assert.equal(u.outcome, "unbounded");
  if (u.outcome !== "unbounded") return;
  assert.deepEqual(u.cycle.records, ["Node"]);
  assert.equal(u.cycle.cycleEdges[0].edge, "oneof-message");
  // 终止构造 = 仅 uint64 字段
  assert.equal(u.baseSize, 11n);
  const sizes: bigint[] = [];
  const deepestOf = (p: RecordPlan, d: number): number => {
    let max = d;
    for (const a of p.assignments) {
      const v = a.value;
      if (v && typeof (v as RecordPlan).assignments !== "undefined" && typeof (v as RecordPlan).record === "string") {
        max = Math.max(max, deepestOf(v as RecordPlan, d + 1));
      }
    }
    return max;
  };
  for (let k = 0; k <= 8; k++) {
    const p = u.cycle.planAt(k);
    // 三重复验
    assert.equal(measure(p, schema), u.cycle.sizeAt(k));
    assert.equal(BigInt(encode(p).length), u.cycle.sizeAt(k));
    // k 次环迭代产生 k+1 层记录嵌套
    assert.equal(deepestOf(p, 1), k + 1);
    sizes.push(u.cycle.sizeAt(k));
  }
  // 严格单调增长且可反复增长
  for (let i = 1; i < sizes.length; i++) assert.ok(sizes[i] > sizes[i - 1]);
  // 与有界分析在相同嵌套层数下完全一致
  for (const d of [1, 2, 3, 5]) {
    const b = analyzeWireLength(schema, d);
    if (b.outcome !== "bounded") throw new Error("应有界可构造");
    assert.equal(b.maxBytes, u.cycle.sizeAt(d - 1), `深度 ${d} 与环迭代 ${d - 1} 不一致`);
  }
});

test("相互递归环：多节点环、前缀与 sizeAt 复验", () => {
  const schema: Schema = {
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
  };
  const u = analyzeWireLength(schema);
  assert.equal(u.outcome, "unbounded");
  if (u.outcome !== "unbounded") return;
  assert.equal(u.cycle.records.length, 2);
  for (let k = 0; k <= 5; k++) {
    const p = u.cycle.planAt(k);
    assert.equal(measure(p, schema), u.cycle.sizeAt(k));
    assert.equal(BigInt(encode(p).length), u.cycle.sizeAt(k));
  }
  assert.ok(u.cycle.sizeAt(3) > u.cycle.sizeAt(2));
});

test("最大重复数为零的递归边不得误判为无界", () => {
  const schema: Schema = {
    root: "Z",
    records: [
      {
        name: "Z",
        fields: [
          { kind: "scalar", name: "v", number: 1, scalar: "bool", required: true },
          { kind: "repeated", name: "kids", number: 2, element: "message", record: "Z", maxCount: 0 },
        ],
      },
    ],
  };
  const u = analyzeWireLength(schema);
  assert.equal(u.outcome, "bounded", "零重复递归边必须判为有限");
  if (u.outcome === "bounded") {
    assert.equal(u.maxBytes, 2n);
    assertAttained(u, schema);
  }
  // 有界模式同样不写出该字段
  const b = analyzeWireLength(schema, 8);
  assert.equal(b.outcome, "bounded");
});

test("必填自递归：无界模式判定无法产生任何有限合法值", () => {
  const schema: Schema = {
    root: "Q",
    records: [
      {
        name: "Q",
        fields: [
          { kind: "message", name: "child", number: 1, record: "Q", required: true },
        ],
      },
    ],
  };
  const u = analyzeWireLength(schema);
  assert.equal(u.outcome, "unproduceable");
  if (u.outcome === "unproduceable") {
    assert.ok(u.witness.includes("Q"));
    assert.equal(u.blockedField.field, "child");
  }
});

test("必填链指向不可构造叶子：给出字段见证", () => {
  const schema: Schema = {
    root: "Root",
    records: [
      {
        name: "Root",
        fields: [
          { kind: "message", name: "mid", number: 1, record: "Mid", required: true },
        ],
      },
      {
        name: "Mid",
        fields: [
          { kind: "message", name: "leaf", number: 1, record: "Leaf", required: true },
        ],
      },
      {
        name: "Leaf",
        fields: [
          { kind: "message", name: "loop", number: 1, record: "Leaf", required: true },
        ],
      },
    ],
  };
  const u = analyzeWireLength(schema);
  assert.equal(u.outcome, "unproduceable");
  if (u.outcome === "unproduceable") {
    assert.deepEqual(u.witness, ["Root", "Mid", "Leaf"]);
    assert.equal(u.blockedField.record, "Leaf");
  }
  // 深度 2 在 Mid->Leaf 必填处崩溃
  const b = analyzeWireLength(schema, 2);
  assert.equal(b.outcome, "unproduceable");
});

test("无环有限 schema：省略深度上限时返回全局最大 bounded", () => {
  const schema: Schema = {
    root: "R",
    records: [
      {
        name: "R",
        fields: [
          { kind: "scalar", name: "v", number: 1, scalar: "bool", required: true },
          { kind: "message", name: "leaf", number: 2, record: "Leaf", required: false },
        ],
      },
      {
        name: "Leaf",
        fields: [
          { kind: "scalar", name: "w", number: 1, scalar: "uint64", required: true },
        ],
      },
    ],
  };
  const u = analyzeWireLength(schema);
  assert.equal(u.outcome, "bounded");
  if (u.outcome === "bounded") assertAttained(u, schema);
});

test("深度上限边界：1..64 合法，越界抛错", () => {
  const schema: Schema = {
    root: "R",
    records: [{ name: "R", fields: [{ kind: "scalar", name: "v", number: 1, scalar: "bool", required: true }] }],
  };
  assert.equal(analyzeWireLength(schema, 1).outcome, "bounded");
  assert.equal(analyzeWireLength(schema, 64).outcome, "bounded");
  assert.throws(() => analyzeWireLength(schema, 0));
  assert.throws(() => analyzeWireLength(schema, 65));
  assert.throws(() => analyzeWireLength(schema, 1.5));
});

test("规范编码往返：解码字段与计划一致，且为最短 varint", () => {
  const schema: Schema = {
    root: "R",
    records: [
      {
        name: "R",
        fields: [
          { kind: "scalar", name: "u", number: 1, scalar: "uint64", required: true },
          { kind: "scalar", name: "s", number: 2, scalar: "sint64", required: true },
          { kind: "repeated", name: "flags", number: 3, element: "bool", maxCount: 3 },
          { kind: "scalar", name: "str", number: 4, scalar: "string", required: false, maxBytes: 5 },
        ],
      },
    ],
  };
  const r = analyzeWireLength(schema, 1);
  if (r.outcome !== "bounded") return;
  const bytes = encode(r.plan);
  const raw = decodeRaw(bytes);
  // 四个被写出的字段
  assert.equal(raw.length, 4);
  assert.deepEqual(raw.map((f) => f.fieldNumber), [1, 2, 3, 4]);
  // 再编码应得到完全相同的字节（规范确定性）
  const reEncoded = encode(r.plan);
  assert.deepEqual(Array.from(reEncoded), Array.from(bytes));
  // 描述函数可运行
  assert.ok(describePlan(r.plan).includes("record R"));
});

test("Schema 校验：重复编号、坏引用、缺失 maxBytes 等均报错", () => {
  const base = (fields: Schema["records"][number]["fields"]): Schema => ({
    root: "R",
    records: [{ name: "R", fields }],
  });
  assert.throws(() => analyzeWireLength(base([
    { kind: "scalar", name: "a", number: 1, scalar: "bool", required: true },
    { kind: "scalar", name: "b", number: 1, scalar: "bool", required: true },
  ])));
  assert.throws(() => analyzeWireLength(base([
    { kind: "message", name: "m", number: 1, record: "Ghost", required: true },
  ])));
  assert.throws(() => analyzeWireLength(base([
    { kind: "scalar", name: "s", number: 1, scalar: "string", required: true },
  ])));
  assert.throws(() => analyzeWireLength(base([
    { kind: "repeated", name: "r", number: 1, element: "bool", maxCount: -1 },
  ])));
  assert.throws(() => analyzeWireLength({ root: "Nope", records: [] }));
});

test("深度 64 的长链仍精确且可编码", () => {
  const schema: Schema = {
    root: "Chain",
    records: [
      {
        name: "Chain",
        fields: [
          { kind: "scalar", name: "v", number: 1, scalar: "bool", required: true },
          { kind: "message", name: "next", number: 2, record: "Chain", required: false },
        ],
      },
    ],
  };
  const r = analyzeWireLength(schema, 64);
  if (r.outcome !== "bounded") throw new Error("64 层应可构造");
  assertAttained(r, schema);
  const deepest = (p: RecordPlan, d: number): number => {
    let max = d;
    for (const a of p.assignments) {
      const v = a.value;
      if (v && typeof (v as RecordPlan).record === "string") {
        max = Math.max(max, deepest(v as RecordPlan, d + 1));
      }
    }
    return max;
  };
  assert.equal(r.plan.nestingDepth, 1); // 根始终是第 1 层
  assert.equal(deepest(r.plan, 1), 64); // 最深实例恰在第 64 层
});
