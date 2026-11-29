/**
 * GF(256) 上的矩阵运算与系统型 MDS 生成矩阵构造。
 *
 * 构造方式：先取 n×k 的 Vandermonde 矩阵 V[r][j] = r^j（r 取 0..n-1，
 * 共 n 个互不相同的域元素，0^0 约定为 1）。任意 k 行构成的方阵
 * 行列式为经典 Vandermonde 行列式 ∏(r_b − r_a) ≠ 0，因此可逆，
 * V 的任意 k 行都线性无关。再令 G = V · (V 的前 k 行)^{-1}，
 * 其前 k 行变为单位阵（系统型：前 k 片即原始分块），
 * 且任取 G 的 k 行仍可逆（行变换保持“任取 k 行可逆”这一性质），
 * 因此 G 是系统型 MDS 生成矩阵。
 */

import { gfInverse, gfMul, gfPow } from "./gf256.ts";

/** 矩阵按行优先存储，元素均为 0..255 的 GF(256) 域元素。 */
export type Matrix = Uint8Array[];

/** 生成矩阵缓存：键为 `${k}x${n}`。 */
const matrixCache = new Map<string, Matrix>();

/**
 * 返回 (k, n) 对应的 n×k 系统型 MDS 生成矩阵。
 * 调用方已保证 1 <= k <= 16 且 k <= n <= 255。
 */
export function codingMatrix(k: number, n: number): Matrix {
  const cacheKey = `${k}x${n}`;
  const cached = matrixCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  // 1. n×k Vandermonde 矩阵，求值点 r = 0,1,...,n-1（互不相同）。
  const vandermonde: Matrix = [];
  for (let r = 0; r < n; r++) {
    const row = new Uint8Array(k);
    for (let j = 0; j < k; j++) {
      row[j] = gfPow(r, j);
    }
    vandermonde.push(row);
  }

  // 2. 取前 k 行并求逆。
  const top = vandermonde.slice(0, k);
  const topInverse = invertMatrix(top);

  // 3. G = V · top^{-1}，结果的前 k 行为单位阵。
  const result: Matrix = [];
  for (let r = 0; r < n; r++) {
    result.push(multiplyRowByMatrix(vandermonde[r]!, topInverse));
  }

  matrixCache.set(cacheKey, result);
  return result;
}

/**
 * 行向量 left（长度 w）右乘 w×w 矩阵 right，返回长度 w 的新行向量。
 */
export function multiplyRowByMatrix(left: Uint8Array, right: Matrix): Uint8Array {
  const width = left.length;
  const out = new Uint8Array(width);
  for (let j = 0; j < width; j++) {
    let acc = 0;
    for (let t = 0; t < width; t++) {
      acc ^= gfMul(left[t]!, right[t]![j]!);
    }
    out[j] = acc;
  }
  return out;
}

/**
 * GF(256) 上的高斯-若尔当消元求逆。
 * 矩阵奇异（不可逆）时抛出错误。
 */
export function invertMatrix(input: Matrix): Matrix {
  const size = input.length;
  // 复制输入，避免修改调用方的矩阵；右侧拼接单位阵。
  const work: Uint8Array[] = input.map((row) => {
    const widened = new Uint8Array(size * 2);
    widened.set(row, 0);
    return widened;
  });
  for (let i = 0; i < size; i++) {
    const identityRow = work[i];
    identityRow[size + i] = 1;
  }

  for (let col = 0; col < size; col++) {
    // 寻找主元行。
    let pivot = -1;
    for (let r = col; r < size; r++) {
      if (work[r][col] !== 0) {
        pivot = r;
        break;
      }
    }
    if (pivot === -1) {
      throw new Error("matrix is singular and cannot be inverted");
    }
    if (pivot !== col) {
      const tmp = work[col]!;
      work[col] = work[pivot]!;
      work[pivot] = tmp;
    }

    // 主元行归一化，使主元位置为 1。
    const pivotRow = work[col]!;
    const pivotValue = pivotRow[col];
    if (pivotValue !== 1) {
      const inv = gfInverse(pivotValue);
      for (let c = 0; c < size * 2; c++) {
        pivotRow[c] = gfMul(pivotRow[c], inv);
      }
    }

    // 消去其余所有行在该列的分量。
    for (let r = 0; r < size; r++) {
      if (r === col) {
        continue;
      }
      const factor = work[r]![col];
      if (factor === 0) {
        continue;
      }
      const targetRow = work[r]!;
      for (let c = 0; c < size * 2; c++) {
        targetRow[c] ^= gfMul(factor, pivotRow[c]);
      }
    }
  }

  return work.map((row) => row.slice(size, size * 2));
}

/**
 * 判断方阵在 GF(256) 上是否可逆（测试用：逐组合验证 MDS 性质）。
 */
export function isInvertible(matrix: Matrix): boolean {
  try {
    invertMatrix(matrix.map((row) => row.slice()));
    return true;
  } catch {
    return false;
  }
}

/**
 * 从 n×k 生成矩阵中按给定行号抽取 k 行，组成 k×k 方阵。
 */
export function selectRows(matrix: Matrix, indices: readonly number[]): Matrix {
  return indices.map((index) => matrix[index]!.slice());
}
