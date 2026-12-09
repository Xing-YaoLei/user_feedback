#!/usr/bin/env node
// End-to-end smoke test of the operable workbench in real Chrome:
// spawns `node server.js --port <port>` (same entry as `npm start -- --port`),
// loads the page with JavaScript enabled, waits for the module-driven render,
// asserts the preview/checks/chips populated, and saves a screenshot.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = process.env.SMOKE_PORT ?? '8137';
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SHOT = '/tmp/cast-plate-workbench.png';

const server = spawn(process.execPath, [path.join(root, 'server.js'), '--port', PORT], {
  cwd: root,
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
server.stdout.on('data', (d) => { log += d.toString(); });
server.stderr.on('data', (d) => { log += d.toString(); });

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function waitForServer(timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (/http:\/\/127\.0\.0\.1:\d+\//.test(log)) return;
    if (server.exitCode !== null) throw new Error('server exited: ' + log);
    await sleep(100);
  }
  throw new Error('server start timeout: ' + log);
}

function asText(x) { return typeof x === 'string' ? x : Buffer.isBuffer(x) ? x.toString('utf8') : String(x ?? ''); }

function chromeDumpSync(url) {
  const r = spawnSync(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--virtual-time-budget=10000', '--dump-dom', url,
  ], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new Error('chrome spawn error: ' + r.error.message);
  if (r.status !== 0) throw new Error('chrome dump failed status=' + r.status + ' signal=' + r.signal + ' stderr=' + asText(r.stderr).slice(0, 500));
  return r.stdout;
}

function chromeShot(url, file) {
  const r = spawnSync(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--window-size=1440,2400', '--virtual-time-budget=10000',
    `--screenshot=${file}`, url,
  ], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  if (r.error) throw new Error('chrome spawn error: ' + r.error.message);
  if (r.status !== 0) throw new Error('chrome shot failed status=' + r.status + ' stderr=' + asText(r.stderr).slice(0, 500));
}

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures += 1;
};

try {
  await waitForServer();
  const base = `http://127.0.0.1:${PORT}`;
  // First the plain HTTP surface.
  const page = await fetch(base + '/').then((r) => r.text());
  check('GET / 200 且为制版页', page.includes('格签制版页'));

  const domA = chromeDumpSync(base + '/');
  check('Chrome 执行模块后预览表已渲染（含 g0x0y0）', domA.includes('data-owner="g0x0y0"'));
  check('预览含六柜 tbody', (domA.match(/<tbody aria-label="柜[0-5]">/g) ?? []).length === 6);
  check('校验列表渲染出通过项', domA.includes('读表结果与制版计划逐格一致') && domA.includes('pass'));
  check('chips 显示字节数', /静态册 <b>9\d{3}<\/b> B/.test(domA));
  check('页面没有把内校正文写死进 HTML（运行时才取数）', !domA.includes('字模8447027'));

  // Deep-link to roll B: the core "first desk row withdrawn" variant.
  const domBPage = chromeDumpSync(base + '/?roll=B');
  check('Chrome 打开 ?roll=B 后预览渲染 B 卷修复归属',
    domBPage.includes('data-owner="g3x0y0"') && domBPage.includes('字模4812576') && domBPage.includes('排3.1'));
  check('B 预览不含被撤首排表头 排3.0', !domBPage.includes('排3.0'));
  check('B 预览仍显示内校占位斜纹格', (domBPage.match(/<td[^>]*><\/td>/g) ?? []).length >= 12);

  chromeShot(base + '/', SHOT);
  check('截图已保存', fs.existsSync(SHOT) && fs.statSync(SHOT).size > 10000, `${SHOT} ${fs.statSync(SHOT)?.size ?? 0} B`);

  // Switch to roll B by loading the page with a hash? The page defaults to A;
  // exercise the B edition route directly in Chrome with JS disabled-style dump
  // (edition has no JS anyway) and via the API.
  const edB = await fetch(base + '/edition/B.html').then((r) => r.text());
  check('/edition/B.html 含修复归属 g3x0y0', edB.includes('g3x0y0') && edB.includes('字模4812576'));
  check('/edition/B.html 不含被撤排 排5.0', !edB.includes('排5.0'));

  console.log(failures ? `\n浏览器冒烟 ${failures} 项失败` : '\n浏览器冒烟通过（截图 ' + SHOT + '）');
} catch (err) {
  console.error('SMOKE ERROR', err);
  failures += 1;
} finally {
  server.kill('SIGTERM');
  await new Promise((r) => server.on('exit', r));
}
process.exit(failures ? 1 : 0);
