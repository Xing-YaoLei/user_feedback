'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const engine = require('../src/lib/engine.js');

test('orientTile：turn=0 无 mirror 为恒等变换', () => {
  const n = 4;
  const src = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
  const out = engine.orientTile(src, n, false, 0);
  assert.deepEqual([...out], [...src]);
});

test('orientTile：turn=2 旋转 180° 与 mirror 无关的对称性质', () => {
  const n = 4;
  const src = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
  const twice = engine.orientTile(src, n, false, 2);
  // 180° 后目标 (0,0) 取源 (3,3)=16
  assert.equal(twice[0], 16);
  assert.equal(twice[15], 1);
});

test('orientTile：竖直 mirror 翻转 x 坐标（turn=0）', () => {
  const n = 3;
  // 每行放置不同的列标记
  const src = new Uint8Array(n * n);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) src[y * n + x] = x; // 值=列号
  const out = engine.orientTile(src, n, true, 0);
  // 翻面后目标 x=0 应取源 x=2（值 2）
  assert.equal(out[0], 2);
  assert.equal(out[1], 1);
  assert.equal(out[2], 0);
});

test('orientTile：turn=1 下源左上角映射到目标 (n-1, 0)', () => {
  const n = 4;
  const src = new Uint8Array(n * n);
  src[0] = 77; // 源左上角
  const out = engine.orientTile(src, n, false, 1);
  // 取景单 turn 语义（经样机逐像素核对）：源 (0,0) 落到目标 (n-1, 0)
  assert.equal(out[0 * n + (n - 1)], 77);
  // 且只有这一个像素被点亮
  assert.equal(out.filter((v) => v === 77).length, 1);
});

test('isMasked：遮边左上含边、右下不含', () => {
  const edges = [1, 2, 30, 30];
  assert.equal(engine.isMasked(0, 2, 32, edges), true);  // 左边界外
  assert.equal(engine.isMasked(1, 2, 32, edges), false); // 左边界含
  assert.equal(engine.isMasked(29, 29, 32, edges), false); // 右-1、下-1 含
  assert.equal(engine.isMasked(30, 29, 32, edges), true);  // 右边界不含
  assert.equal(engine.isMasked(29, 30, 32, edges), true);  // 下边界不含
});

test('composeRoll：黑底、零值透底、非零遮盖、order 叠放次序', () => {
  // 2x2 底片；构造两个底片在同一格叠放
  const manifest = {
    size: 2,
    tiles: [
      { id: 'low', pos: [0, 0], turn: 0, mirror: false, order: 1, edges: [0, 0, 2, 2], first: 'a.bin', second: 'a.bin' },
      { id: 'high', pos: [0, 0], turn: 0, mirror: false, order: 2, edges: [0, 0, 2, 2], first: 'b.bin', second: 'b.bin' },
    ],
    views: [{ edition: 0, crop: [0, 0, 2, 2] }],
  };
  // low: 全 9；high: 左上角 0（透底），其余 5
  const low = new Uint8Array([9, 9, 9, 9]);
  const high = new Uint8Array([0, 5, 5, 5]);
  const tiles = new Map([['a.bin', low], ['b.bin', high]]);
  const roll = engine.composeRoll(manifest, tiles, 0);
  const view = engine.cropView(roll, manifest.views[0].crop);
  // 透底处显示下层 9，其余被 5 遮盖
  assert.deepEqual([...view], [9, 5, 5, 5]);
});

test('composeRoll：越界裁剪格按黑底 0 填充', () => {
  const manifest = {
    size: 2,
    tiles: [{ id: 't', pos: [1, 1], turn: 0, mirror: false, order: 1, edges: [0, 0, 2, 2], first: 'a.bin', second: 'a.bin' }],
    views: [{ edition: 0, crop: [0, 0, 3, 3] }],
  };
  const tiles = new Map([['a.bin', new Uint8Array([7, 7, 7, 7])]]);
  const roll = engine.composeRoll(manifest, tiles, 0);
  const view = engine.cropView(roll, manifest.views[0].crop);
  assert.equal(view[0], 0); // 左上角无底片 -> 黑底
  assert.equal(view[8], 7); // (2,2) 落在底片 (1,1)
});

test('grayToRGBA：三通道相等且完全不透明', () => {
  const rgba = engine.grayToRGBA(new Uint8Array([0, 200]));
  assert.deepEqual([...rgba], [0, 0, 0, 255, 200, 200, 200, 255]);
});

test('planColdReads：只纳入与裁剪框相交的底片且按资源去重', () => {
  const manifest = {
    size: 2,
    tiles: [
      { id: 'in', pos: [0, 0], edges: [0, 0, 2, 2], first: 'in.bin', second: 'in.bin' },
      { id: 'out', pos: [10, 10], edges: [0, 0, 2, 2], first: 'out.bin', second: 'out.bin' },
    ],
    views: [
      { edition: 0, crop: [0, 0, 2, 2] },
      { edition: 0, crop: [0, 0, 2, 2] }, // 同资源复用
    ],
  };
  const plan = engine.planColdReads(manifest);
  assert.deepEqual(plan.resources, ['in.bin']);
  assert.deepEqual(plan.newPerView[0], ['in.bin']);
  assert.deepEqual(plan.newPerView[1], []); // 第二格无新请求
});

test('planColdReads：换版后第二版资源计入读取', () => {
  const manifest = {
    size: 2,
    tiles: [
      { id: 't', pos: [0, 0], edges: [0, 0, 2, 2], first: 'v0.bin', second: 'v1.bin' },
    ],
    views: [
      { edition: 0, crop: [0, 0, 2, 2] },
      { edition: 1, crop: [0, 0, 2, 2] },
    ],
  };
  const plan = engine.planColdReads(manifest);
  assert.deepEqual(plan.resources.sort(), ['v0.bin', 'v1.bin']);
  assert.deepEqual(plan.newPerView[1], ['v1.bin']);
});
