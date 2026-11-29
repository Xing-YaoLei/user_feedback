// 端到端示例：演示有界/无界分析、构造计划复验与 JSON 序列化。
// 运行：node --experimental-strip-types examples/demo.ts
import {
  analyzeWireLength,
  encode,
  measure,
  planToJSON,
  describePlan,
  type Schema,
} from "../src/index.ts";

const schema: Schema = {
  root: "Document",
  records: [
    {
      name: "Document",
      fields: [
        { kind: "scalar", name: "id", number: 1, scalar: "uint64", required: true },
        { kind: "scalar", name: "title", number: 2, scalar: "string", required: true, maxBytes: 128 },
        {
          kind: "repeated",
          name: "tags",
          number: 3,
          element: "string",
          maxCount: 100n, // bigint 表达大数量
          maxBytes: 16,
        },
        {
          kind: "oneof",
          name: "body",
          options: [
            { name: "text", number: 4, type: "string", maxBytes: 4096 },
            { name: "child", number: 5, type: "message", record: "Document" },
          ],
        },
      ],
    },
  ],
};

console.log("=== 有界分析（深度上限 3）===");
const bounded = analyzeWireLength(schema, 3);
if (bounded.outcome === "bounded") {
  console.log("最大合法字节数:", bounded.maxBytes.toString());
  console.log("独立测量复验:", measure(bounded.plan, schema).toString());
  console.log("真实编码长度:", encode(bounded.plan).length);
  console.log(describePlan(bounded.plan));
}

console.log("\n=== 无界分析（不给深度上限）===");
const unbounded = analyzeWireLength(schema);
console.log("结局:", unbounded.outcome);
if (unbounded.outcome === "unbounded") {
  console.log("增长环:", unbounded.cycle.records.join(" -> "));
  console.log("终止构造字节:", unbounded.baseSize.toString());
  for (const k of [0, 1, 2, 10]) {
    const plan = unbounded.cycle.planAt(k);
    console.log(
      `环迭代 k=${k}: sizeAt=${unbounded.cycle.sizeAt(k)} ` +
      `measure=${measure(plan, schema)} 编码=${encode(plan).length}`,
    );
  }
  console.log("\nk=1 的 JSON 构造计划（紧凑、可人工复验）:");
  console.log(JSON.stringify(planToJSON(unbounded.cycle.planAt(1)), null, 2));
}
