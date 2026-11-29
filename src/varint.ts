// Varint 与 Protobuf 线格式基础工具（无符号 varint、zigzag、tag）。
// 所有尺寸函数接受任意大的非负 bigint；编码函数限定 64 位值域。

export const MAX_UINT64 = (1n << 64n) - 1n;
export const MIN_SINT64 = -(1n << 63n);
export const MAX_SINT64 = (1n << 63n) - 1n;
export const MAX_FIELD_NUMBER = (1 << 29) - 1;

/** 非负整数的二进制位数（bitLength(0) === 0n），按 32 位分块精确计算 */
export function bitLength(value: bigint): bigint {
  if (value < 0n) throw new Error("bitLength 仅支持非负整数");
  let v = value;
  let n = 0n;
  while (v > 0n) {
    const chunk = Number(v & 0xffffffffn);
    v >>= 32n;
    if (v > 0n) {
      // 还有更高位：本块固定贡献 32 位（含前导零）
      n += 32n;
    } else {
      // 最高块：只数有效位
      n += BigInt(chunk === 0 ? 0 : 32 - Math.clz32(chunk));
    }
  }
  return n;
}

/**
 * 非负 varint 的最短编码字节数：ceil(bitLength/7)。
 * 对任意大的长度前缀同样适用（前缀本身是规范最短 varint，不设 10 字节上限）。
 */
export function uvarintSize(value: bigint): bigint {
  if (value < 0n) throw new Error("uvarintSize 仅支持非负整数");
  if (value === 0n) return 1n;
  return (bitLength(value) + 6n) / 7n;
}

/** 规范（最短）无符号 varint 编码，value 必须在 uint64 值域内 */
export function encodeUvarint(value: bigint): Uint8Array {
  if (value < 0n || value > MAX_UINT64) {
    throw new Error("varint 值超出 uint64 范围");
  }
  const out: number[] = [];
  let v = value;
  while (v >= 0x80n) {
    out.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  out.push(Number(v));
  return Uint8Array.from(out);
}

/** 解码无符号 varint，返回值与消耗的字节数；非最短编码抛错（规范写出不允许） */
export function decodeUvarint(buf: Uint8Array, offset = 0): { value: bigint; size: number } {
  let shift = 0n;
  let result = 0n;
  let i = offset;
  let lastByte = 0;
  for (;;) {
    if (i >= buf.length) throw new Error("varint 被截断");
    lastByte = buf[i];
    result |= BigInt(lastByte & 0x7f) << shift;
    i++;
    if ((lastByte & 0x80) === 0) break;
    shift += 7n;
    if (shift > 63n) throw new Error("varint 超出 64 位");
  }
  // 最短编码校验：多字节编码的末字节不允许为 0（否则存在更短写法）；单字节 0 合法
  const size = i - offset;
  if (size > 1 && lastByte === 0) throw new Error("非最短 varint 编码");
  if (size === 10 && lastByte > 1) throw new Error("varint 超出 64 位");
  return { value: result, size };
}

/** sint64 zigzag 编码：0->0, -1->1, 1->2, -2->3 ... */
export function zigzagEncode(signed: bigint): bigint {
  if (signed < 0n) return ~(signed << 1n);
  return signed << 1n;
}

/** zigzag 解码 */
export function zigzagDecode(encoded: bigint): bigint {
  return (encoded >> 1n) ^ -(encoded & 1n);
}

/** tag = (field_number << 3) | wire_type 的 varint 字节数 */
export function tagSize(fieldNumber: number, wireType: number): bigint {
  return uvarintSize(BigInt(fieldNumber << 3 | wireType));
}
