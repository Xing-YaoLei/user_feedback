'use strict';
// 用真实样本核对合成引擎：
//  - A 卷四格（全部 edition=0）必须与样机 receipt 的灰度 SHA-256 逐格一致；
//  - B 卷格 1/2（edition=0）同样一致；
//  - B 卷格 3/4（edition=1）必须与 A 对应格不同——旧样机正是在这里出错
//    （两卷第三、四张 PNG 逐像素相同），新看样台必须按版次区分。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const engine = require('../src/lib/engine.js');

function sha(gray) {
  return crypto.createHash('sha256').update(gray).digest('hex');
}

function renderRoll(rollDir) {
  const root = path.resolve(__dirname, '..', rollDir);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'input.json'), 'utf8'));
  const { perView } = engine.planResources(manifest);
  const all = new Map();
  for (const list of perView) {
    for (const r of list) {
      if (!all.has(r)) all.set(r, new Uint8Array(fs.readFileSync(path.join(root, r))));
    }
  }
  const frames = manifest.views.map((view, i) => {
    const edition = view.edition | 0;
    const local = new Map();
    for (const r of perView[i]) local.set(r, all.get(r));
    const roll = engine.composeRoll(manifest, local, edition);
    return engine.cropView(roll, view.crop);
  });
  return { manifest, frames, perView, all, root };
}

function run() {
  const receiptA = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, '..', 'sample', 'record-A', 'receipt.json'), 'utf8')
  ).result;
  const A = renderRoll('sample/A');
  const B = renderRoll('sample/B');
  let failures = 0;
  const check = (cond, msg) => {
    console.log((cond ? '  OK  ' : ' FAIL ') + msg);
    if (!cond) failures++;
  };

  console.log('A 卷（四格均为 edition=0，应对照样机记录）：');
  A.frames.forEach((g, i) => {
    check(sha(g) === receiptA[i], `格 ${i + 1} 灰度 SHA-256 与样机一致 ${sha(g)}`);
  });

  console.log('B 卷：');
  B.frames.forEach((g, i) => {
    const edition = B.manifest.views[i].edition | 0;
    if (edition === 0) {
      check(sha(g) === receiptA[i], `格 ${i + 1} edition=0 与样机一致 ${sha(g)}`);
    } else {
      check(sha(g) !== receiptA[i], `格 ${i + 1} edition=1 与旧样机（误用 edition=0）不同 ${sha(g)}`);
      let changed = 0;
      for (let k = 0; k < g.length; k++) if (g[k] !== A.frames[i][k]) changed++;
      check(changed > 0, `格 ${i + 1} 换版后有 ${changed} 个像素变化（共 ${g.length} 像素）`);
    }
  });

  // 旧样机的缺陷复现：record-A 与 record-B 的四张 PNG 逐字节相同
  for (let i = 1; i <= 4; i++) {
    const a = fs.readFileSync(path.resolve(__dirname, '..', 'sample', 'record-A', `frame-0${i}.png`));
    const b = fs.readFileSync(path.resolve(__dirname, '..', 'sample', 'record-B', `frame-0${i}.png`));
    check(Buffer.compare(a, b) === 0, `旧样机 record 第 ${i} 张 A/B PNG 逐字节相同（缺陷样本）`);
  }

  console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`);
  process.exit(failures === 0 ? 0 : 1);
}

run();
