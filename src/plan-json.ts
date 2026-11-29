// 把构造计划转成 JSON 安全、可人工复验的紧凑结构。
// 大重复数只出现 count 数字与单条 item 计划，绝不实际展开。
// 字段级 bytes 由本模块按线格式公式独立计算，不读取分析器缓存。

import type {
  FieldAssignment,
  FieldSizeDetail,
  RecordPlan,
  ScalarPlanValue,
  ValuePlan,
} from "./types.ts";
import { tagSize, uvarintSize } from "./varint.ts";
import { scalarVarintPayload } from "./scalar.ts";
import { WIRE_LEN_DELIM, WIRE_VARINT } from "./analyzer.ts";

export interface JSONScalar {
  type: "bool" | "uint64" | "sint64" | "string" | "bytes";
  value?: boolean | string;
  decimal?: string; // uint64/sint64 的十进制文本
  maxBytes?: number;
  note?: string;
}

export interface JSONRepeated {
  type: "repeated";
  element: string;
  packed: boolean;
  count: string; // 十进制文本，支持极大数量
  item?: JSONScalar;
  itemPlan?: JSONPlan;
}

export interface JSONField {
  field: string;
  number: number;
  bytes: string;
  detail?: string;
  scalar?: JSONScalar;
  record?: JSONPlan;
  repeated?: JSONRepeated;
  oneofEmpty?: boolean;
}

export interface JSONPlan {
  record: string;
  bytes: string;
  nestingDepth: number;
  fields: JSONField[];
}

export function planToJSON(
  plan: RecordPlan,
  details?: FieldSizeDetail[],
): JSONPlan {
  const detailMap = new Map((details ?? []).map((d) => [d.field, d]));
  return convert(plan, detailMap);
}

function convert(
  plan: RecordPlan,
  detailMap: Map<string, FieldSizeDetail>,
): JSONPlan {
  return {
    record: plan.record,
    bytes: plan.bytes.toString(),
    nestingDepth: plan.nestingDepth,
    fields: plan.assignments.map((a) => convertAssignment(a, detailMap)),
  };
}

function convertAssignment(
  a: FieldAssignment,
  detailMap: Map<string, FieldSizeDetail>,
): JSONField {
  const detail = detailMap.get(a.field);
  const base: JSONField = {
    field: a.field,
    number: a.number,
    bytes: measureAssignment(a).toString(),
    detail: detail?.note,
  };
  fillValue(base, a.value);
  return base;
}

function fillValue(out: JSONField, v: ValuePlan): void {
  if (isRecord(v)) {
    out.record = convert(v, new Map());
    return;
  }
  if (v.kind === "repeated") {
    out.repeated = {
      type: "repeated",
      element: v.element,
      packed: v.packed,
      count: v.count.toString(),
      item: v.item ? scalarToJSON(v.item) : undefined,
      itemPlan: v.itemPlan ? convert(v.itemPlan, new Map()) : undefined,
    };
    if (v.stringItem) {
      out.repeated.item = {
        type: "string",
        maxBytes: v.stringItem.maxBytes,
        note: "每项均为该最大形态，重复 count 次",
      };
    }
    if (v.bytesItem) {
      out.repeated.item = {
        type: "bytes",
        maxBytes: v.bytesItem.maxBytes,
        note: "每项均为该最大形态，重复 count 次",
      };
    }
    return;
  }
  if (v.kind === "oneof-empty") {
    out.oneofEmpty = true;
    return;
  }
  out.scalar = scalarToJSON(v);
}

function scalarToJSON(v: ScalarPlanValue): JSONScalar {
  if (v.kind === "bool") return { type: "bool", value: v.value };
  if (v.kind === "uint64") return { type: "uint64", decimal: v.value.toString() };
  if (v.kind === "sint64") return { type: "sint64", decimal: v.value.toString() };
  if (v.kind === "string") {
    return {
      type: "string",
      maxBytes: v.maxBytes,
      value: v.maxBytes <= 32
        ? v.content
        : `${v.content.slice(0, 32)}…（共 ${v.maxBytes} 字节）`,
    };
  }
  return { type: "bytes", maxBytes: v.maxBytes, note: `${v.maxBytes} 个零字节` };
}

function isRecord(v: ValuePlan): v is RecordPlan {
  return v.kind === "record";
}

// ---------------------------------------------------------------------------
// 独立线长公式（与 codec.measurePlan 同源思想，此处本地复算以便 JSON 字段分解）
// ---------------------------------------------------------------------------

export function measureAssignment(a: FieldAssignment): bigint {
  const v = a.value;
  if (isRecord(v)) {
    const inner = measureRecord(v);
    return tagSize(a.number, WIRE_LEN_DELIM) + uvarintSize(inner) + inner;
  }
  if (v.kind === "repeated") {
    if (v.count === 0n) return 0n;
    if (v.packed) {
      const per = scalarVarintPayload(v.item!);
      const payload = per * v.count;
      return tagSize(a.number, WIRE_LEN_DELIM) + uvarintSize(payload) + payload;
    }
    if (v.element === "message") {
      const inner = measureRecord(v.itemPlan!);
      const per = tagSize(a.number, WIRE_LEN_DELIM) + uvarintSize(inner) + inner;
      return per * v.count;
    }
    const maxBytes = v.element === "string"
      ? v.stringItem!.maxBytes
      : v.bytesItem!.maxBytes;
    const per = tagSize(a.number, WIRE_LEN_DELIM) +
      uvarintSize(BigInt(maxBytes)) + BigInt(maxBytes);
    return per * v.count;
  }
  if (v.kind === "oneof-empty") return 0n;
  if (v.kind === "string" || v.kind === "bytes") {
    const payload = BigInt(v.maxBytes);
    return tagSize(a.number, WIRE_LEN_DELIM) + uvarintSize(payload) + payload;
  }
  return tagSize(a.number, WIRE_VARINT) + scalarVarintPayload(v);
}

function measureRecord(plan: RecordPlan): bigint {
  let total = 0n;
  for (const a of plan.assignments) total += measureAssignment(a);
  return total;
}
