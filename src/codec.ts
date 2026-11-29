// 规范编码器、独立线长测量器与原始解码器。
// measurePlan 不依赖分析器的 bytes 字段，按线格式规则独立重算，用于交叉复验；
// encodePlan 真正产出规范字节；decodeRaw 按 wire type 解出原始字段，供往返测试。

import type {
  FieldAssignment,
  RecordPlan,
  Schema,
  ScalarPlanValue,
  ValuePlan,
} from "./types.ts";
import {
  decodeUvarint,
  encodeUvarint,
  tagSize,
  uvarintSize,
  zigzagDecode,
  zigzagEncode,
} from "./varint.ts";
import { scalarVarintPayload } from "./scalar.ts";
import { WIRE_LEN_DELIM, WIRE_VARINT } from "./analyzer.ts";

function concat(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function encodeTag(fieldNumber: number, wireType: number): Uint8Array {
  return encodeUvarint(BigInt(fieldNumber << 3 | wireType));
}

function utf8Bytes(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

function encodeScalarVarint(v: ScalarPlanValue): Uint8Array {
  if (v.kind === "bool") return encodeUvarint(v.value ? 1n : 0n);
  if (v.kind === "uint64") return encodeUvarint(v.value);
  if (v.kind === "sint64") return encodeUvarint(zigzagEncode(v.value));
  throw new Error(`${v.kind} 不是 varint 标量`);
}

function encodeLengthDelimitedScalar(v: ScalarPlanValue): Uint8Array {
  const payload = v.kind === "string" ? utf8Bytes(v.content) : v.kind === "bytes" ? v.content : null;
  if (!payload) throw new Error(`${v.kind} 不是 length-delimited 标量`);
  return concat([encodeUvarint(BigInt(payload.length)), payload]);
}

/** 单次编码允许实体化的最大重复元素数；超过则应使用 measurePlan 做符号复验 */
const MATERIALIZE_LIMIT = 1_000_000n;

/** 按构造计划产出规范编码字节；超大重复数（>10^6）会显式报错而非耗尽内存 */
export function encodePlan(plan: RecordPlan): Uint8Array {
  assertMaterializable(plan);
  const chunks: Uint8Array[] = [];
  for (const a of plan.assignments) {
    encodeAssignment(a, chunks);
  }
  return concat(chunks);
}

function assertMaterializable(plan: RecordPlan): void {
  for (const a of plan.assignments) {
    const v = a.value;
    if (v.kind === "repeated") {
      if (v.count > MATERIALIZE_LIMIT) {
        throw new Error(
          `字段 ${a.field} 的重复数 ${v.count} 超过实体化上限 ${MATERIALIZE_LIMIT}：` +
          "该构造用于符号尺寸分析，请改用 measurePlan 复验，不要实际展开",
        );
      }
      if (v.itemPlan) assertMaterializable(v.itemPlan);
    } else if (isRecordPlan(v)) {
      assertMaterializable(v);
    }
  }
}

function encodeAssignment(a: FieldAssignment, chunks: Uint8Array[]): void {
  const v = a.value;
  if (isRecordPlan(v)) {
    const payload = encodePlan(v);
    chunks.push(encodeTag(a.number, WIRE_LEN_DELIM));
    chunks.push(encodeUvarint(BigInt(payload.length)));
    chunks.push(payload);
    return;
  }
  if (v.kind === "repeated") {
    encodeRepeated(a, v, chunks);
    return;
  }
  if (v.kind === "oneof-empty") return;
  if (v.kind === "string" || v.kind === "bytes") {
    chunks.push(encodeTag(a.number, WIRE_LEN_DELIM));
    chunks.push(encodeLengthDelimitedScalar(v));
    return;
  }
  chunks.push(encodeTag(a.number, WIRE_VARINT));
  chunks.push(encodeScalarVarint(v));
}

function encodeRepeated(
  a: FieldAssignment,
  v: Extract<ValuePlan, { kind: "repeated" }>,
  chunks: Uint8Array[],
): void {
  if (v.count === 0n) return;

  if (v.packed) {
    const itemBytes = encodeScalarVarint(v.item!);
    const payload = new Uint8Array(Number(v.count) * itemBytes.length);
    for (let i = 0; i < Number(v.count); i++) payload.set(itemBytes, i * itemBytes.length);
    chunks.push(encodeTag(a.number, WIRE_LEN_DELIM));
    chunks.push(encodeUvarint(BigInt(payload.length)));
    chunks.push(payload);
    return;
  }

  if (v.element === "message") {
    const itemBytes = encodePlan(v.itemPlan!);
    const count = Number(v.count);
    for (let i = 0; i < count; i++) {
      chunks.push(encodeTag(a.number, WIRE_LEN_DELIM));
      chunks.push(encodeUvarint(BigInt(itemBytes.length)));
      chunks.push(itemBytes);
    }
    return;
  }

  const item: ScalarPlanValue = v.element === "string"
    ? { kind: "string", maxBytes: v.stringItem!.maxBytes, content: v.stringItem!.content }
    : { kind: "bytes", maxBytes: v.bytesItem!.maxBytes, content: v.bytesItem!.content };
  const itemPayload = encodeLengthDelimitedScalar(item);
  const count = Number(v.count);
  for (let i = 0; i < count; i++) {
    chunks.push(encodeTag(a.number, WIRE_LEN_DELIM));
    chunks.push(itemPayload);
  }
}

// ---------------------------------------------------------------------------
// 独立测量：完全忽略 plan.bytes，按线格式公式重算
// ---------------------------------------------------------------------------

export function measurePlan(plan: RecordPlan, schema: Schema): bigint {
  if (!schema.records.some((r) => r.name === plan.record)) {
    throw new Error(`measurePlan: 未知记录 ${plan.record}`);
  }
  return measurePlanStandalone(plan);
}

function measureAssignment(a: FieldAssignment): bigint {
  const v = a.value;
  if (isRecordPlan(v)) {
    const inner = measurePlanStandalone(v);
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
      const inner = measurePlanStandalone(v.itemPlan!);
      const per = tagSize(a.number, WIRE_LEN_DELIM) + uvarintSize(inner) + inner;
      return per * v.count;
    }
    const maxBytes = v.element === "string" ? v.stringItem!.maxBytes : v.bytesItem!.maxBytes;
    const per = tagSize(a.number, WIRE_LEN_DELIM) + uvarintSize(BigInt(maxBytes)) + BigInt(maxBytes);
    return per * v.count;
  }
  if (v.kind === "oneof-empty") return 0n;
  if (v.kind === "string" || v.kind === "bytes") {
    const payload = BigInt(v.maxBytes);
    return tagSize(a.number, WIRE_LEN_DELIM) + uvarintSize(payload) + payload;
  }
  return tagSize(a.number, WIRE_VARINT) + scalarVarintPayload(v);
}

function measurePlanStandalone(plan: RecordPlan): bigint {
  let total = 0n;
  for (const a of plan.assignments) total += measureAssignment(a);
  return total;
}

// ---------------------------------------------------------------------------
// 原始解码器（按 wire type，不解释语义；用于编码往返与最短 varint 校验）
// ---------------------------------------------------------------------------

export interface RawField {
  fieldNumber: number;
  wireType: number;
  value: bigint | Uint8Array | RawField[][];
}

export function decodeRaw(buf: Uint8Array): RawField[] {
  const fields: RawField[] = [];
  let offset = 0;
  while (offset < buf.length) {
    const tag = decodeUvarint(buf, offset);
    offset += tag.size;
    const fieldNumber = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);
    if (wireType === WIRE_VARINT) {
      const v = decodeUvarint(buf, offset);
      offset += v.size;
      fields.push({ fieldNumber, wireType, value: v.value });
    } else if (wireType === WIRE_LEN_DELIM) {
      const len = decodeUvarint(buf, offset);
      offset += len.size;
      const payload = buf.subarray(offset, offset + Number(len.value));
      offset += Number(len.value);
      fields.push({ fieldNumber, wireType, value: new Uint8Array(payload) });
    } else {
      throw new Error(`不支持的 wire type ${wireType}（本模块仅产出 0/2）`);
    }
  }
  return fields;
}

/** 解码并把 sint64 的 zigzag 还原，用于断言具体数值 */
export function rawVarintAs(field: RawField, signed: boolean): bigint {
  if (field.wireType !== WIRE_VARINT) throw new Error("字段不是 varint");
  return signed ? zigzagDecode(field.value as bigint) : (field.value as bigint);
}

function isRecordPlan(v: ValuePlan): v is RecordPlan {
  return v.kind === "record";
}
