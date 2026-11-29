// 公共入口。
//
// analyzeWireLength(schema, depthLimit?)
//   depthLimit 给 1..64 的整数：有界分析，返回该深度预算下的精确最大合法字节数与构造计划；
//   省略：无界分析，区分 unproduceable / unbounded / 有限（bounded）三种结局。

import type {
  AnalysisResult,
  RecordPlan,
  Schema,
} from "./types.ts";
import { validateSchema } from "./schema.ts";
import { analyzeBounded, analyzeUnbounded } from "./analyzer.ts";
import { encodePlan, measurePlan } from "./codec.ts";

export { planToJSON } from "./plan-json.ts";
export type { JSONPlan } from "./plan-json.ts";

export function analyzeWireLength(
  schema: Schema,
  depthLimit?: number,
): AnalysisResult {
  validateSchema(schema);
  return depthLimit === undefined
    ? analyzeUnbounded(schema)
    : analyzeBounded(schema, depthLimit);
}

/** 按构造计划产出规范编码字节（canonical：最短 varint、无未知字段、空重复不写） */
export function encode(plan: RecordPlan): Uint8Array {
  return encodePlan(plan);
}

/** 独立重算构造计划的线长，用于与分析器报告值交叉复验 */
export function measure(plan: RecordPlan, schema: Schema): bigint {
  return measurePlan(plan, schema);
}

export { decodeRaw } from "./codec.ts";
export * from "./types.ts";

/** 人类可读的紧凑构造计划文本（大数量不展开） */
export function describePlan(plan: RecordPlan, indent = 0): string {
  const pad = "  ".repeat(indent);
  const lines: string[] = [
    `${pad}record ${plan.record} (${plan.bytes}B, depth=${plan.nestingDepth}) {`,
  ];
  for (const a of plan.assignments) {
    lines.push(describeAssignment(a, indent + 1));
  }
  lines.push(`${pad}}`);
  return lines.join("\n");
}

function describeAssignment(a: { field: string; number: number; value: import("./types.ts").ValuePlan }, indent: number): string {
  const pad = "  ".repeat(indent);
  const v = a.value;
  if (v.kind === "record") {
    const child = describePlan(v, indent + 1);
    return `${pad}#${a.number} ${a.field}:\n${child}`;
  }
  if (v.kind === "repeated") {
    const head = `${pad}#${a.number} ${a.field}: repeated<${v.element}> count=${v.count} packed=${v.packed}`;
    if (v.itemPlan) return `${head}\n${describePlan(v.itemPlan, indent + 2)}`;
    if (v.item) return `${head} item=${describeScalar(v.item)}`;
    if (v.stringItem) return `${head} item=string(${v.stringItem.maxBytes}B)`;
    if (v.bytesItem) return `${head} item=bytes(${v.bytesItem.maxBytes}B)`;
    return head;
  }
  if (v.kind === "oneof-empty") return `${pad}#${a.number} ${a.field}: <oneof 缺省>`;
  return `${pad}#${a.number} ${a.field}: ${describeScalar(v)}`;
}

function describeScalar(v: import("./types.ts").ScalarPlanValue): string {
  switch (v.kind) {
    case "bool":
      return `bool(${v.value})`;
    case "uint64":
      return `uint64(${v.value})`;
    case "sint64":
      return `sint64(${v.value})`;
    case "string":
      return `string(${v.maxBytes} UTF-8 bytes)`;
    case "bytes":
      return `bytes(${v.maxBytes} bytes)`;
  }
}
