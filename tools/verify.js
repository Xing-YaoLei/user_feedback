#!/usr/bin/env node
// Cell-by-cell verification report for both issued editions.
// Usage: node tools/verify.js
import { buildEdition } from '../src/build.js';

let failed = false;
for (const roll of ['A', 'B']) {
  const ed = await buildEdition(roll);
  const r = ed.report;
  console.log(`\n=== ${roll} 卷  六柜整册  ${ed.bytes} / ${r.limit} bytes  ${r.ok ? 'PASS' : 'FAIL'} ===`);
  console.log(`公开刻度 ${r.scaleCount} 列 · 公开排 ${r.rowCount} 排 · 柜 ${r.cabinetCount} · 内校占位合并格 ${r.blankAnchors}`);
  for (const c of r.checks) {
    console.log(`  ${c.ok ? '✓' : '✗'} ${c.name}${c.detail ? ` — ${c.detail}` : ''}`);
    if (!c.ok) failed = true;
  }
  // Print a compact coordinate spot-check table through the reader model.
  const read = r.reader;
  const picks = [
    ['柜0', null, '刻度00'],
    ['柜3', roll === 'B' ? '排3.1' : '排3.0', '刻度00'],
    ['柜5', roll === 'B' ? '排5.1' : '排5.0', '刻度00'],
  ];
  for (const [cab, head, scale] of picks) {
    const c = read.cabinets.find((x) => x.label === cab);
    const row = c.rows.find((x) => x.head === (head ?? c.rows[0].head));
    const j = read.scales.indexOf(scale);
    const cell = row.cells[j];
    console.log(`  查对 ${cab}/${row.head}/${scale} -> ${cell.owner ? `${cell.owner} ${cell.text}` : '（空）'}`);
  }
}
if (failed) {
  console.error('\n验证失败');
  process.exit(1);
}
console.log('\n全部成品逐格校验通过。');
