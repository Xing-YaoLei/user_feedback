// 标量类型的规范最大形态：无未知字段、最短 varint。
// bool 取 true；uint64 取 2^64-1；sint64 取 -2^63（zigzag 后同样占满 10 字节）；
// string 取恰好 maxBytes 个 UTF-8 字节（ASCII 'A'）；bytes 取 maxBytes 个零字节。

import type { ScalarKind, ScalarPlanValue } from "./types.ts";
import { MAX_UINT64, MIN_SINT64, uvarintSize, zigzagEncode } from "./varint.ts";

export function maxScalarPlan(kind: ScalarKind, maxBytes?: number): ScalarPlanValue {
  switch (kind) {
    case "bool":
      return { kind: "bool", value: true };
    case "uint64":
      return { kind: "uint64", value: MAX_UINT64 };
    case "sint64":
      return { kind: "sint64", value: MIN_SINT64 };
    case "string":
      return { kind: "string", maxBytes: maxBytes as number, content: "A".repeat(maxBytes as number) };
    case "bytes":
      return { kind: "bytes", maxBytes: maxBytes as number, content: new Uint8Array(maxBytes as number) };
  }
}

/** 标量值作为 varint 载荷时的字节数（bool/uint64/sint64） */
export function scalarVarintPayload(value: ScalarPlanValue): bigint {
  switch (value.kind) {
    case "bool":
      return 1n;
    case "uint64":
      return uvarintSize(value.value);
    case "sint64":
      return uvarintSize(zigzagEncode(value.value));
    default:
      throw new Error(`${value.kind} 不是 varint 标量`);
  }
}

/** 字符串/字节值的载荷字节数（不含 tag 与长度前缀） */
export function lengthDelimitedPayload(value: ScalarPlanValue): bigint {
  if (value.kind === "string") return BigInt(value.maxBytes);
  if (value.kind === "bytes") return BigInt(value.maxBytes);
  throw new Error(`${value.kind} 不是 length-delimited 标量`);
}

export function isNumericScalar(kind: ScalarKind | "message"): kind is "bool" | "uint64" | "sint64" {
  return kind === "bool" || kind === "uint64" || kind === "sint64";
}
