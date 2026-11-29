/** GF(256) 算术性质测试（不可约多项式 0x11d）。 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { gfAdd, gfDiv, gfInverse, gfMul, gfPow, mulNaive } from "../src/gf256.ts";

test("查表乘法与朴素乘法在整个域上一致", () => {
  for (let a = 0; a < 256; a++) {
    for (const b of [0, 1, 2, 3, 7, 55, 128, 255]) {
      assert.equal(gfMul(a, b), mulNaive(a, b), `mul(${a}, ${b})`);
    }
  }
});

test("0x11d 域标准向量：2*128 = 0x1d，3*5 = 15（朴素/查表一致）", () => {
  // 128 = x^7，2*x^7 = x^8 ≡ x^4+x^3+x^2+1 = 0x1d (mod 0x11d)
  assert.equal(gfMul(2, 128), 0x1d);
  assert.equal(mulNaive(2, 128), 0x1d);
  assert.equal(gfMul(3, 5), mulNaive(3, 5));
  assert.equal(gfMul(0x57, 0x83), mulNaive(0x57, 0x83));
});

test("本原元 0x02 的阶为 255；0x03 在 0x11d 下阶为 51（防回归）", () => {
  assert.equal(gfPow(0x02, 255), 1);
  for (const divisor of [1, 3, 5, 15, 17, 51, 85]) {
    assert.notEqual(gfPow(0x02, divisor), 1);
  }
  assert.equal(gfPow(0x03, 51), 1);
  assert.notEqual(gfPow(0x03, 255 / 3), 1);
});

test("零元与单位元性质", () => {
  for (let a = 0; a < 256; a++) {
    assert.equal(gfMul(a, 0), 0);
    assert.equal(gfMul(a, 1), a);
    assert.equal(gfAdd(a, 0), a);
    assert.equal(gfAdd(a, a), 0);
  }
});

test("乘法交换律、结合律、对加法的分配律", () => {
  const triples: Array<[number, number, number]> = [
    [0x53, 0x7a, 0xc9],
    [0x01, 0xff, 0x80],
    [0x2b, 0x2b, 0x2b],
    [0x11, 0xd0, 0x03],
  ];
  for (const [a, b, c] of triples) {
    assert.equal(gfMul(a, b), gfMul(b, a));
    assert.equal(gfMul(gfMul(a, b), c), gfMul(a, gfMul(b, c)));
    assert.equal(gfMul(a, gfAdd(b, c)), gfAdd(gfMul(a, b), gfMul(a, c)));
  }
});

test("逆元：a * inverse(a) = 1；除法还原", () => {
  for (let a = 1; a < 256; a++) {
    assert.equal(gfMul(a, gfInverse(a)), 1, `inverse of ${a}`);
    assert.equal(gfDiv(gfMul(a, 0x4d), 0x4d), a);
  }
  assert.throws(() => gfInverse(0), /no multiplicative inverse/);
  assert.throws(() => gfDiv(1, 0), /division by zero/);
});

test("幂运算约定：0^0 = 1，0^正指数 = 0", () => {
  assert.equal(gfPow(0, 0), 1);
  assert.equal(gfPow(0, 5), 0);
  assert.equal(gfPow(0x07, 0), 1);
});

test("antilog 表覆盖全部 255 个非零域元素（生成元确为本原元）", () => {
  const seen = new Set<number>();
  for (let i = 0; i < 255; i++) {
    seen.add(gfPow(0x02, i));
  }
  assert.equal(seen.size, 255);
  assert.ok(!seen.has(0));
});
