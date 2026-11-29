import { test } from "node:test";
import assert from "node:assert/strict";
import {
  bitLength,
  decodeUvarint,
  encodeUvarint,
  tagSize,
  uvarintSize,
  zigzagDecode,
  zigzagEncode,
  MAX_UINT64,
  MIN_SINT64,
} from "../src/varint.ts";

test("uvarintSize：1、127/128、16383/16384 等 varint 边界精确", () => {
  assert.equal(uvarintSize(0n), 1n);
  assert.equal(uvarintSize(1n), 1n);
  assert.equal(uvarintSize(127n), 1n);
  assert.equal(uvarintSize(128n), 2n);
  assert.equal(uvarintSize(16383n), 2n);
  assert.equal(uvarintSize(16384n), 3n);
  assert.equal(uvarintSize((1n << 21n) - 1n), 3n);
  assert.equal(uvarintSize(1n << 21n), 4n);
  assert.equal(uvarintSize(MAX_UINT64), 10n);
});

test("uvarintSize：支持任意大长度前缀（不设 10 字节上限）", () => {
  const v = 1n << 700n; // 701 位 -> 101 字节
  assert.equal(bitLength(v), 701n);
  assert.equal(uvarintSize(v), 101n);
  assert.equal(uvarintSize((1n << 70n) - 1n), 10n); // 70 位仍为 10 字节
  assert.equal(uvarintSize(1n << 70n), 11n); // 第 71 位跨入 11 字节
});

test("encodeUvarint/decodeUvarint 往返且拒绝非最短编码", () => {
  for (const v of [0n, 1n, 127n, 128n, 16384n, MAX_UINT64, 1n << 32n]) {
    const buf = encodeUvarint(v);
    const dec = decodeUvarint(buf);
    assert.equal(dec.value, v);
    assert.equal(dec.size, buf.length);
    assert.equal(BigInt(buf.length), uvarintSize(v));
  }
  // 0 的规范编码就是单字节 0x00；两字节 0x80 0x00 属于非最短编码，必须被拒绝
  assert.deepEqual(Array.from(encodeUvarint(0n)), [0]);
  assert.throws(() => decodeUvarint(Uint8Array.from([0x80, 0x00])));
  // 连续 11 个续行字节超出 64 位 varint
  assert.throws(() =>
    decodeUvarint(Uint8Array.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00])));
});

test("zigzag：边界值与往返", () => {
  assert.equal(zigzagEncode(0n), 0n);
  assert.equal(zigzagEncode(-1n), 1n);
  assert.equal(zigzagEncode(1n), 2n);
  assert.equal(zigzagEncode(MIN_SINT64), MAX_UINT64);
  assert.equal(zigzagDecode(MAX_UINT64), MIN_SINT64);
  for (const s of [0n, 1n, -1n, 42n, -42n, MIN_SINT64, (1n << 62n)]) {
    assert.equal(zigzagDecode(zigzagEncode(s)), s);
  }
});

test("tagSize：字段编号与 wire type 的 tag varint 字节数", () => {
  assert.equal(tagSize(1, 0), 1n); // (1<<3)|0 = 8
  assert.equal(tagSize(1, 2), 1n); // 10
  assert.equal(tagSize(15, 2), 1n); // 122
  assert.equal(tagSize(16, 0), 2n); // 128
  assert.equal(tagSize(2047, 2), 2n);
  assert.equal(tagSize(2048, 0), 3n);
});
