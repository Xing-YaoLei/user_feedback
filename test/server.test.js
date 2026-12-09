// HTTP-level tests for `npm start -- --port <port>` (server.js).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../server.js';
import { EDITION_LIMIT_BYTES } from '../src/verify.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

let server;
let base;

before(async () => {
  server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

async function get(pathname, init) {
  const res = await fetch(base + pathname, init);
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: res.headers, text: buf.toString('utf8'), bytes: buf.length };
}

test('GET / 返回制版页 HTML', async () => {
  const r = await get('/');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/html/);
  assert.ok(r.text.includes('格签制版页'));
  assert.ok(r.text.includes('/app.js'));
});

test('静态资源与共享核心模块可被页面加载', async () => {
  for (const p of ['/app.js', '/styles.css', '/src/plate.js', '/src/table.js', '/src/document.js']) {
    const r = await get(p);
    assert.equal(r.status, 200, `${p} -> ${r.status}`);
    assert.ok(r.bytes > 100, `${p} 内容过小`);
  }
  const app = await get('/app.js');
  assert.ok(app.text.includes("from '/src/plate.js'"));
});

test('/api/rolls 报告两卷真实数据且体积合规', async () => {
  const r = await get('/api/rolls');
  assert.equal(r.status, 200);
  const json = JSON.parse(r.text);
  assert.deepEqual(json.rolls.map((x) => x.key), ['A', 'B']);
  for (const roll of json.rolls) {
    assert.equal(roll.cabinetCount, 6);
    assert.equal(roll.scaleCount, 20);
    assert.ok(roll.rowCount === 60 || roll.rowCount === 54);
    assert.ok(roll.bytes <= EDITION_LIMIT_BYTES);
    assert.equal(roll.ok, true);
  }
});

test('/api/source?roll=A 返回未改动的原格册', async () => {
  const r = await get('/api/source?roll=A');
  assert.equal(r.status, 200);
  assert.ok(r.text.includes('<tbody aria-label="柜0">'));
  assert.ok(r.text.includes('data-owner="g0x0y0"'));
  assert.ok(r.text.includes('刻度23')); // 原始数据保留内校刻度声明
});

test('/api/edition?roll=B 返回 <=10KiB 的完整静态册且无内校泄漏', async () => {
  const r = await get('/api/edition?roll=B');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/html; charset=utf-8/);
  assert.ok(r.bytes <= EDITION_LIMIT_BYTES, `${r.bytes} 超预算`);
  assert.ok(r.text.startsWith('<!doctype html>'));
  assert.ok(r.text.includes('<tbody aria-label="柜5">'));
  assert.ok(r.text.includes('g3x0y0') && r.text.includes('字模4812576')); // 修复后的跨排归属
  assert.ok(!r.text.includes('字模9485067')); // B 柜5 首排内校字模正文不得流出
  assert.ok(!r.text.includes('排5.0')); // 被撤首排表头不得流出
});

test('/edition/A.html 友好路径与下载参数', async () => {
  const r = await get('/edition/A.html');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/html/);
  assert.ok(r.text.includes('字模2536836'));
  assert.ok(!r.text.includes('字模8447027'));
  const d = await get('/edition/A.html?download=1');
  assert.match(d.headers.get('content-disposition') ?? '', /edition-a\.html/);
});

test('/api/verify?roll=A 返回全部通过的校验报告', async () => {
  const r = await get('/api/verify?roll=A');
  assert.equal(r.status, 200);
  const json = JSON.parse(r.text);
  assert.equal(json.ok, true);
  assert.ok(json.checks.length >= 6);
  assert.ok(json.checks.every((c) => c.ok), JSON.stringify(json.checks.filter((c) => !c.ok)));
});

test('非法卷别 400 与路径穿越被拦截', async () => {
  const bad = await get('/api/source?roll=C');
  assert.equal(bad.status, 400);
  const trav = await get('/sample/../package.json');
  assert.ok([403, 404].includes(trav.status), `穿越路径状态 ${trav.status}`);
  const missing = await get('/nope');
  assert.equal(missing.status, 404);
});

test('CLI 入口 `node server.js --port <port>` 可启动并服务', async (t) => {
  const child = spawn(process.execPath, [path.join(root, 'server.js'), '--port', '0'], {
    cwd: root,
    env: { ...process.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  child.stdout.on('data', (d) => { stdout += d.toString(); });
  child.stderr.on('data', (d) => { stdout += d.toString(); });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('server 启动超时: ' + stdout)), 15000);
      const tick = setInterval(() => {
        const m = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(stdout);
        if (m) { clearInterval(tick); clearTimeout(timer); resolve(Number(m[1])); }
      }, 100);
      child.on('exit', (code) => { clearInterval(tick); clearTimeout(timer); reject(new Error(`server 提前退出 code=${code}: ${stdout}`)); });
    });
    const m = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(stdout);
    const port = Number(m[1]);
    const res = await fetch(`http://127.0.0.1:${port}/api/rolls`);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.rolls.length, 2);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.on('exit', resolve));
  }
});
