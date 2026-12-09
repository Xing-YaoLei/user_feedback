#!/usr/bin/env node
// End-to-end proof with the real local Chrome engine and JavaScript disabled:
// dump the rendered DOM of each standalone edition via headless Chrome and
// read it with the same static table expansion a no-script reader uses.
//
// Usage: npm run chrome-nojs   (Chrome must be installed; skips with code 0
//        and a notice if no Chrome/Chromium binary is found.)

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseHtml, findTables, readTable, readCell } from '../src/table.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  path.join(os.homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
];

function findChrome() {
  for (const p of CANDIDATES) if (fs.existsSync(p)) return p;
  for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
    const r = spawnSync('which', [name], { encoding: 'utf8' });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  return null;
}

const chrome = findChrome();
if (!chrome) {
  console.log('未找到本机 Chrome/Chromium，跳过真实浏览器禁脚本检查（Node 读表断言已由 npm test 覆盖）。');
  process.exit(0);
}
console.log('使用浏览器:', chrome);

let failures = 0;
for (const roll of ['A', 'B']) {
  const file = path.join(root, 'dist', `edition-${roll.toLowerCase()}.html`);
  if (!fs.existsSync(file)) {
    console.error(`缺少 ${file}，请先运行 npm run build`);
    process.exit(1);
  }
  const url = pathToFileURL(file).href;
  const args = [
    // Classic headless + --disable-javascript reliably dumps the static DOM in
    // this Chrome build; --headless=new with script settings returned empty.
    '--headless',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-javascript',
    '--dump-dom',
    url,
  ];
  const r = spawnSync(chrome, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (r.status !== 0) {
    console.error(`Chrome dump 失败 (${roll}):`, r.stderr.slice(0, 800));
    failures += 1;
    continue;
  }
  const dom = r.stdout;
  const reader = readTable(findTables(parseHtml(dom))[0]);
  const rows = reader.cabinets.reduce((n, c) => n + c.rows.length, 0);
  const checks = [
    [`${roll} 禁脚本 DOM 含 20 个刻度列`, reader.scales.length === 20, `${reader.scales.length}`],
    [`${roll} 禁脚本 DOM 含 ${roll === 'A' ? 60 : 54} 个排头`, rows === (roll === 'A' ? 60 : 54), `${rows}`],
    [`${roll} 禁脚本 DOM 不含任何 script 标签`, !/<script/i.test(dom), `script tags=${(dom.match(/<script/gi) ?? []).length}`],
    [`${roll} 无内校正文 字模8447027`, !dom.includes('字模8447027'), ''],
    [`${roll} 无撤下刻度 刻度02`, !dom.includes('刻度02'), ''],
  ];
  if (roll === 'B') {
    checks.push(
      ['B 禁脚本读到修复后的跨排归属 柜3/排3.1/刻度00',
        JSON.stringify(readCell(reader, '柜3', '排3.1', '刻度00')) === JSON.stringify({ owner: 'g3x0y0', text: '字模4812576' }),
        JSON.stringify(readCell(reader, '柜3', '排3.1', '刻度00'))],
      ['B 内校占位 柜5/排5.1/刻度00 为空',
        JSON.stringify(readCell(reader, '柜5', '排5.1', '刻度00')) === JSON.stringify({ owner: '', text: '' }), ''],
      ['B 无被撤首排表头 排5.0', !dom.includes('排5.0'), ''],
    );
  } else {
    checks.push(
      ['A 禁脚本读到 柜0/排0.0/刻度00',
        JSON.stringify(readCell(reader, '柜0', '排0.0', '刻度00')) === JSON.stringify({ owner: 'g0x0y0', text: '字模2536836' }),
        JSON.stringify(readCell(reader, '柜0', '排0.0', '刻度00'))],
      ['A 内校占位 柜0/排0.0/刻度20 为空',
        JSON.stringify(readCell(reader, '柜0', '排0.0', '刻度20')) === JSON.stringify({ owner: '', text: '' }), ''],
    );
  }
  for (const [name, ok, detail] of checks) {
    console.log(`  ${ok ? '✓' : '✗'} [Chrome 禁脚本] ${name}${detail ? ` — ${detail}` : ''}`);
    if (!ok) failures += 1;
  }
}
if (failures) {
  console.error(`\nChrome 禁脚本检查 ${failures} 项失败`);
  process.exit(1);
}
console.log('\n真实 Chrome（JavaScript 关闭）逐格检查通过。');
