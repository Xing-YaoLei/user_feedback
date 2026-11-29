/**
 * 生成矩阵的 MDS 性质穷举测试。
 *
 * 对小参数枚举全部 C(n, k) 个 k 行组合，每个组合都必须构成可逆方阵；
 * 同时验证系统型结构（前 k 行为单位阵），以及矩阵×逆矩阵 = 单位阵。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { codingMatrix, invertMatrix, isInvertible, selectRows } from "../src/matrix.ts";
import { gfMul } from "../src/gf256.ts";
import { combinations } from "./helpers.ts";

function assertIsIdentity(matrix: Uint8Array[]): void {
  const size = matrix.length;
  for (let i = 0; i < size; i++) {
    for (let j = 0; j < size; j++) {
      assert.equal(matrix[i]![j], i === j ? 1 : 0, `identity mismatch at (${i}, ${j})`);
    }
  }
}

test("系统型结构：生成矩阵前 k 行恒为单位阵", () => {
  for (const [k, n] of [[1, 1], [2, 5], [3, 3], [5, 8], [16, 20]] as const) {
    const matrix = codingMatrix(k, n);
    assert.equal(matrix.length, n);
    assertIsIdentity(selectRows(matrix, Array.from({ length: k }, (_, i) => i)));
  }
});

test("MDS 穷举：(k=1..5) 全部 C(n,k) 个行组合均可逆", () => {
  const cases: Array<[number, number]> = [
    [1, 3],
    [2, 4],
    [2, 6],
    [3, 5],
    [3, 7],
    [4, 6],
    [4, 8],
    [5, 7],
    [5, 9],
  ];
  for (const [k, n] of cases) {
    const matrix = codingMatrix(k, n);
    let checked = 0;
    for (const combo of combinations(n, k)) {
      const square = selectRows(matrix, combo);
      assert.ok(
        isInvertible(square),
        `k=${k},n=${n}: rows ${combo.join(",")} must be invertible for a true MDS matrix`,
      );
      checked++;
    }
    assert.equal(checked, binomial(n, k));
  }
});

test("边界参数 k=n：矩阵本身即单位阵且可逆", () => {
  const matrix = codingMatrix(4, 4);
  assertIsIdentity(matrix);
  assert.ok(isInvertible(matrix));
});

test("逆矩阵互逆：M · M^{-1} = I", () => {
  const matrix = codingMatrix(4, 7);
  for (const combo of combinations(7, 4)) {
    const square = selectRows(matrix, combo);
    const inverse = invertMatrix(square.map((row) => row.slice()));
    const size = 4;
    for (let i = 0; i < size; i++) {
      for (let j = 0; j < size; j++) {
        let acc = 0;
        for (let t = 0; t < size; t++) {
          acc ^= gfMul(square[i]![t]!, inverse[t]![j]!);
        }
        assert.equal(acc, i === j ? 1 : 0);
      }
    }
  }
});

test("奇异矩阵被明确识别（破坏一行后不再可逆）", () => {
  const matrix = codingMatrix(3, 5);
  const broken = selectRows(matrix, [0, 1, 2]);
  broken[1] = broken[0]!.slice(); // 复制第 0 行，制造线性相关
  assert.equal(isInvertible(broken), false);
  assert.throws(() => invertMatrix(broken), /singular/);
});

function binomial(n: number, k: number): number {
  let result = 1;
  for (let i = 1; i <= k; i++) {
    result = (result * (n - k + i)) / i;
  }
  return result;
}
