'use strict';
// 冷开预算测算：四格依次走完，只读取与各格裁剪框相交的底片资源，
// 同一资源跨格复用只计一次，input.json 计入一次。统计未压缩响应体。
const fs = require('fs');
const path = require('path');
const engine = require('../src/lib/engine.js');

function measure(rollDir) {
  const root = path.resolve(__dirname, '..', rollDir);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'input.json'), 'utf8'));
  const inputBytes = fs.statSync(path.join(root, 'input.json')).size;
  // 与浏览器看样台同一份读取计划（engine.planColdReads），保证口径一致
  const plan = engine.planColdReads(manifest);
  const fetched = new Set(plan.resources);
  const perView = [];
  manifest.views.forEach((view, vi) => {
    const fresh = plan.newPerView[vi];
    let bytes = 0;
    for (const r of fresh) bytes += fs.statSync(path.join(root, r)).size;
    perView.push({ view: vi + 1, edition: view.edition | 0, newResources: fresh.length, newBytes: bytes });
  });
  let tileBytes = 0;
  for (const r of fetched) tileBytes += fs.statSync(path.join(root, r)).size;
  const total = inputBytes + tileBytes;
  const reads = 1 + fetched.size; // input.json 一次 + 每个去重底片一次
  console.log(`\n${rollDir}：input.json=${inputBytes}B，去重底片 ${fetched.size} 个=${tileBytes}B，` +
    `响应 ${reads} 次，合计=${total}B (预算 57344B，${total <= 57344 ? '达标' : '超限'})`);
  for (const v of perView) console.log(`  格${v.view} edition=${v.edition} 新读资源 ${v.newResources} 个，新增 ${v.newBytes}B`);
  return { total, inputBytes, tileBytes, count: fetched.size, reads };
}

const a = measure('sample/A');
const b = measure('sample/B');
if (a.total > 57344 || b.total > 57344) process.exit(1);
