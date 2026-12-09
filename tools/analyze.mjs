// 临时分析脚本：用核心算法核算 sample/A 与 sample/B，与样机记录比对。
// 用法: node tools/analyze.mjs [A|B]
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { computeRoll, compareWithRecord } from '../src/core.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const roll = process.argv[2] || 'A';
const rollDir = path.join(root, 'sample', roll);

const manifestText = await readFile(path.join(rollDir, 'input.json'), 'utf8');
const manifest = JSON.parse(manifestText);

const readText = async (rel) => readFile(path.join(rollDir, rel), 'utf8');
const result = await computeRoll(manifest, readText, { manifestBytes: Buffer.byteLength(manifestText) });

console.log(`=== 卷 ${roll} ===`);
console.log('分件总数:', result.componentCount);
console.log('读取文件字节(脚本+映射):', result.scriptMapBytes, ' + input', result.manifestBytes, ' = ', result.totalBytes);
for (const b of result.buildResults) {
  const read = b.components.filter((c) => c.read);
  const skipped = b.components.filter((c) => c.skipped);
  console.log(`  ${b.label}: 命中位置 ${b.keys.length}；读取分件 ${read.length}（跳过零覆盖 ${skipped.length}: ${skipped.map((c) => path.basename(c.script)).join(',')}）`);
}
console.log('新增(差集):', result.added.length, ' 退出(差集):', result.retired.length);
console.log('旧轮全部:', result.oldKeys.length, ' 新轮全部:', result.newKeys.length);

for (const kind of ['added', 'retired']) {
  const recPath = path.join(root, 'sample', `record-${roll}`, `${kind}.json`);
  const rec = JSON.parse(await readFile(recPath, 'utf8'));
  const cmp = compareWithRecord(result[kind], rec);
  console.log(`\n--- 与 record-${roll}/${kind}.json 核对 ---`);
  console.log('match:', cmp.match, 'actual', cmp.actualCount, 'expected', cmp.expectedCount);
  if (cmp.missing.length) console.log('记录有/核算无 missing:', cmp.missing.slice(0, 30));
  if (cmp.extra.length) console.log('核算有/记录无 extra:', cmp.extra.slice(0, 30));
}

// 与 receipt.result 对照
const receipt = JSON.parse(await readFile(path.join(root, 'sample', `record-${roll}`, 'receipt.json'), 'utf8'));
console.log('\nreceipt result[0] len', receipt.result[0].length, ' result[1] len', receipt.result[1].length);
const cmpA = compareWithRecord(result.added, receipt.result[0]);
const cmpR = compareWithRecord(result.retired, receipt.result[1]);
console.log('added vs receipt[0]:', cmpA.match, 'missing', cmpA.missing.length, 'extra', cmpA.extra.length, cmpA.extra.slice(0,10));
console.log('retired vs receipt[1]:', cmpR.match, 'missing', cmpR.missing.length, 'extra', cmpR.extra.length, cmpR.extra.slice(0,10));

// 保存核算结果供查看
const out = { added: result.added, retired: result.retired, oldKeys: result.oldKeys, newKeys: result.newKeys };
await import('node:fs/promises').then((fs) => fs.writeFile(path.join(root, 'tools', `out-${roll}.json`), JSON.stringify(out, null, 1)));
console.log('\nwritten tools/out-' + roll + '.json');
