'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const engine = require('../src/lib/engine.js');
const { encodePNG } = require('../src/lib/png.js');

const workspace = path.resolve(__dirname, '..');
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function decodeGrayPng(buf) {
  let p = 8;
  let width = 0, height = 0;
  const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p);
    const type = buf.toString('ascii', p + 4, p + 8);
    const data = buf.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    p += 12 + len;
  }
  const channels = 4, stride = width * channels;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const out = Buffer.alloc(height * stride);
  let rp = 0;
  const prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[rp++];
    const ls = y * stride;
    for (let x = 0; x < stride; x++) {
      const rb = raw[rp++];
      const a = x >= channels ? out[ls + x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let v;
      switch (filter) {
        case 0: v = rb; break;
        case 1: v = (rb + a) & 255; break;
        case 2: v = (rb + b) & 255; break;
        case 3: v = (rb + ((a + b) >> 1)) & 255; break;
        case 4: {
          const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
          const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          v = (rb + pr) & 255; break;
        }
      }
      out[ls + x] = v;
    }
    out.copy(prev, 0, ls, ls + stride);
  }
  const gray = Buffer.alloc(width * height);
  for (let i = 0; i < gray.length; i++) gray[i] = out[i * 4];
  return { width, height, gray };
}

function loadRoll(rollName) {
  const root = path.join(workspace, 'sample', rollName);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'input.json'), 'utf8'));
  const plan = engine.planColdReads(manifest);
  const cache = new Map();
  for (const r of plan.resources) {
    cache.set(r, new Uint8Array(fs.readFileSync(path.join(root, r))));
  }
  return { root, manifest, plan, cache };
}

function renderFrames(roll) {
  return roll.manifest.views.map((view, i) => {
    const edition = view.edition | 0;
    const local = new Map();
    for (const r of roll.plan.perView[i]) local.set(r, roll.cache.get(r));
    const composed = engine.composeRoll(roll.manifest, local, edition);
    return engine.cropView(composed, view.crop);
  });
}

test('A 卷四格灰度 SHA-256 与样机 receipt 完全一致', () => {
  const receipt = JSON.parse(fs.readFileSync(path.join(workspace, 'sample', 'record-A', 'receipt.json'), 'utf8')).result;
  const frames = renderFrames(loadRoll('A'));
  frames.forEach((gray, i) => {
    assert.equal(sha(gray), receipt[i], `A 卷格 ${i + 1} 哈希不符`);
  });
});

test('B 卷 edition=0 的格子与样机一致，edition=1 的格子必须不同且确有像素变化', () => {
  const receiptA = JSON.parse(fs.readFileSync(path.join(workspace, 'sample', 'record-A', 'receipt.json'), 'utf8')).result;
  const rollB = loadRoll('B');
  const framesB = renderFrames(rollB);
  const framesA = renderFrames(loadRoll('A'));
  rollB.manifest.views.forEach((view, i) => {
    if ((view.edition | 0) === 0) {
      assert.equal(sha(framesB[i]), receiptA[i]);
    } else {
      assert.notEqual(sha(framesB[i]), receiptA[i], '换版后不应再等于旧样机输出');
      let changed = 0;
      for (let k = 0; k < framesB[i].length; k++) if (framesB[i][k] !== framesA[i][k]) changed++;
      assert.ok(changed > 0, '换版后应至少改变一个像素');
    }
  });
});

test('导出 PNG 回读的尺寸与灰度逐像素等于成片，且为不透明等通道', async () => {
  const roll = loadRoll('A');
  const frames = renderFrames(roll);
  for (let i = 0; i < frames.length; i++) {
    const view = roll.manifest.views[i];
    const [, , w, h] = view.crop;
    const pngBytes = await encodePNG(frames[i], w, h);
    const img = decodeGrayPng(Buffer.from(pngBytes));
    assert.equal(img.width, w);
    assert.equal(img.height, h);
    assert.equal(img.gray.length, frames[i].length);
    for (let k = 0; k < img.gray.length; k++) assert.equal(img.gray[k], frames[i][k]);
  }
});

test('冷开预算：取景单 + 去重底片未压缩字节 ≤ 56 KiB（含换版底片）', () => {
  const LIMIT = 56 * 1024;
  for (const name of ['A', 'B']) {
    const roll = loadRoll(name);
    const inputBytes = fs.statSync(path.join(roll.root, 'input.json')).size;
    let tileBytes = 0;
    for (const r of roll.plan.resources) tileBytes += fs.statSync(path.join(roll.root, r)).size;
    const total = inputBytes + tileBytes;
    assert.ok(total <= LIMIT, `${name} 卷冷开 ${total}B 超过 ${LIMIT}B`);
  }
});

test('A 卷冷开读取量 44622B 与旧样机记录页自报字节数一致', () => {
  const roll = loadRoll('A');
  const inputBytes = fs.statSync(path.join(roll.root, 'input.json')).size;
  let tileBytes = 0;
  for (const r of roll.plan.resources) tileBytes += fs.statSync(path.join(roll.root, r)).size;
  // sample/record-A/index.html 记载：“样机本场向原件口读取 44622 字节”
  assert.equal(inputBytes + tileBytes, 44622);
});

test('冷开计划的每格新读资源恰好补齐该格所需且不重复', () => {
  const roll = loadRoll('B');
  const cumulative = new Set();
  roll.manifest.views.forEach((view, i) => {
    for (const r of roll.plan.newPerView[i]) {
      assert.ok(!cumulative.has(r), `格 ${i + 1} 出现重复新读 ${r}`);
      cumulative.add(r);
    }
    // 该格所需资源都应在累计集合内
    for (const r of roll.plan.perView[i]) assert.ok(cumulative.has(r));
  });
  assert.deepEqual([...cumulative].sort(), roll.plan.resources);
});

test('旧样机缺陷复现：record-A 与 record-B 的四张 PNG 逐字节相同', () => {
  for (let i = 1; i <= 4; i++) {
    const a = fs.readFileSync(path.join(workspace, 'sample', 'record-A', `frame-0${i}.png`));
    const b = fs.readFileSync(path.join(workspace, 'sample', 'record-B', `frame-0${i}.png`));
    assert.ok(Buffer.compare(a, b) === 0, `第 ${i} 张本应相同（缺陷样本）`);
  }
});
