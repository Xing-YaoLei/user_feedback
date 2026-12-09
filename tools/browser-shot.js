/*
 * 用本机 Chrome 无头模式对运行中的读片台做真实浏览器核验：
 *  - 加载 ?roll=X&autorun=1，等待页面自动冷开接片；
 *  - 截图输出到指定 PNG，并 dump DOM 供断言。
 * 用法：node tools/browser-shot.js <url> <outPng> [domFile] [waitMs]
 */
'use strict';
const { spawnSync } = require('child_process');
const fs = require('fs');

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
];
const chrome = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
if (!chrome) { console.error('no chrome found'); process.exit(2); }

const [url, outPng, domFile, waitMs = 15000] = process.argv.slice(2);
const userDir = fs.mkdtempSync('/tmp/darkfield-chrome-');
const args = [
  '--headless=new', '--disable-gpu', '--no-sandbox',
  '--user-data-dir=' + userDir,
  '--virtual-time-budget=' + waitMs,
  '--window-size=1200,2600',
  '--screenshot=' + outPng,
];
if (domFile) args.push('--dump-dom');
args.push(url);
const r = spawnSync(chrome, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
if (domFile && r.stdout) fs.writeFileSync(domFile, r.stdout);
fs.rmSync(userDir, { recursive: true, force: true });
if (r.status !== 0 || !fs.existsSync(outPng)) {
  console.error('chrome failed', r.status, r.stderr && r.stderr.slice(0, 500));
  process.exit(1);
}
console.log('screenshot ->', outPng, fs.statSync(outPng).size, 'bytes');
if (domFile) console.log('dom ->', domFile);
