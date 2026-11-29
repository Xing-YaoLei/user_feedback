/**
 * GF(2^8) 有限域算术。
 *
 * 不可约多项式为 0x11d = x^8 + x^4 + x^3 + x^2 + 1。
 * 注意：该多项式下 0x03（x+1）的阶仅为 51，并非本原元；
 * 0x02（即 x）的阶为 255，是本原元，因此以 0x02 建 log/antilog 表。
 * 乘法查表完成，除法/逆元/幂次均基于对数表实现。
 */

/** 不可约多项式 0x11d 去掉 x^8 项后的低 8 位，xtime 约减时使用。 */
const REDUCTION_POLY = 0x1d;

/** 本原元 0x02 = x，在 0x11d 域中阶为 255。 */
const GENERATOR = 0x02;

/** antilog 表：exp[i] = GENERATOR^i，长度 510，避免取模。 */
const expTable = new Uint8Array(510);
/** log 表：log[GENERATOR^i] = i，0 没有对数，log[0] 保留为 0。 */
const logTable = new Uint8Array(256);

{
  let value = 1;
  for (let i = 0; i < 255; i++) {
    expTable[i] = value;
    expTable[i + 255] = value;
    logTable[value] = i;
    value = mulNaive(value, GENERATOR);
  }
}

/**
 * 不依赖查找表的朴素乘法，仅用于建表与测试交叉校验。
 * 固定 8 轮：每轮按 b 的最低位决定是否累加 a，再把 a 做一次 xtime
 * （左移一位；若移位前高位为 1，则异或不可约多项式低 8 位做模约减）。
 */
export function mulNaive(a: number, b: number): number {
  let product = 0;
  let x = a & 0xff;
  let y = b & 0xff;
  for (let bit = 0; bit < 8; bit++) {
    if ((y & 1) !== 0) {
      product ^= x;
    }
    const highBit = x & 0x80;
    x = (x << 1) & 0xff;
    if (highBit !== 0) {
      x ^= REDUCTION_POLY;
    }
    y >>>= 1;
  }
  return product & 0xff;
}

/** GF(256) 乘法（查表实现）。 */
export function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) {
    return 0;
  }
  return expTable[(logTable[a] + logTable[b]) % 255];
}

/** GF(256) 除法；b 为 0 时抛出错误。 */
export function gfDiv(a: number, b: number): number {
  if (b === 0) {
    throw new Error("GF(256) division by zero");
  }
  if (a === 0) {
    return 0;
  }
  const logA = logTable[a];
  const logB = logTable[b];
  return expTable[(logA - logB + 255) % 255];
}

/** 乘法逆元；0 没有逆元，抛出错误。 */
export function gfInverse(a: number): number {
  if (a === 0) {
    throw new Error("zero has no multiplicative inverse in GF(256)");
  }
  return expTable[(255 - logTable[a]) % 255];
}

/**
 * GF(256) 幂运算 base^exponent。
 * 约定 0^0 = 1（与 Vandermonde 矩阵第一列恒为 1 的需求一致）。
 */
export function gfPow(base: number, exponent: number): number {
  if (!Number.isInteger(exponent) || exponent < 0) {
    throw new Error("exponent must be a non-negative integer");
  }
  if (base === 0) {
    return exponent === 0 ? 1 : 0;
  }
  return expTable[(logTable[base] * exponent) % 255];
}

/** GF(256) 加法（即按位异或）。 */
export function gfAdd(a: number, b: number): number {
  return (a ^ b) & 0xff;
}
