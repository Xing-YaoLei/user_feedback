import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../server.js';
import { computeRoll } from '../src/core.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WS = path.resolve(HERE, '..');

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

describe('静态页面与共享引擎', () => {
  test('GET / 返回核对页 HTML（含关键挂载点与下载按钮）', async () => {
    const r = await fetch(`${base}/`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /text\/html/);
    const html = await r.text();
    for (const needle of ['两轮试印', 'download-added', 'download-retired', 'folder-input', '?roll=']) {
      assert.ok(html.includes(needle), `页面应包含 ${needle}`);
    }
  });

  test('前端模块与核心引擎以 JS MIME 提供', async () => {
    const app = await fetch(`${base}/app.js`);
    assert.equal(app.status, 200);
    assert.match(app.headers.get('content-type'), /text\/javascript/);
    const core = await fetch(`${base}/src/core.js`);
    assert.equal(core.status, 200);
    assert.match(core.headers.get('content-type'), /text\/javascript/);
    const css = await fetch(`${base}/styles.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type'), /text\/css/);
  });

  test('/api/rolls 列出随题 A/B 两卷与自造新试印 demo', async () => {
    const r = await fetch(`${base}/api/rolls`);
    assert.equal(r.status, 200);
    const j = await r.json();
    const ids = j.rolls.map((x) => x.id);
    assert.ok(ids.includes('A') && ids.includes('B'));
    assert.ok(ids.includes('demo'));
    const a = j.rolls.find((x) => x.id === 'A');
    assert.equal(a.inputUrl, '/sample/A/input.json');
    const demo = j.rolls.find((x) => x.id === 'demo');
    assert.equal(demo.inputUrl, '/fixtures/demo/input.json');
    const dm = await fetch(`${base}/fixtures/demo/e1/a.js.map`);
    assert.equal(dm.status, 200);
    assert.match(dm.headers.get('content-type'), /application\/json/);
  });
});

describe('回放计量接口（与 sample/replay.py 同构）', () => {
  test('带 X-Replay-Session 的卷读取按未压缩正文计量，/reset 清零', async () => {
    const session = 'test-meter-1';
    const headers = { 'X-Replay-Session': session };
    const r1 = await fetch(`${base}/sample/A/input.json`, { headers });
    assert.equal(r1.status, 200);
    const body1 = await r1.arrayBuffer();
    assert.equal(body1.byteLength, 2036);

    const r2 = await fetch(`${base}/sample/A/e1/b4.js`, { headers });
    assert.equal(r2.status, 200);
    const body2 = await r2.arrayBuffer();
    assert.equal(body2.byteLength, 1062);

    const m = await (await fetch(`${base}/meters`, { headers })).json();
    assert.equal(m.reads, 2);
    assert.equal(m.bytes, 2036 + 1062);

    await fetch(`${base}/reset`, { method: 'POST', headers });
    const m2 = await (await fetch(`${base}/meters`, { headers })).json();
    assert.deepEqual(m2, {});
  });

  test('record-* 样机记录路径不计入卷原件口计量', async () => {
    const session = 'test-meter-2';
    const headers = { 'X-Replay-Session': session };
    await fetch(`${base}/sample/record-A/added.json`, { headers });
    const m = await (await fetch(`${base}/meters`, { headers })).json();
    assert.equal(m.reads, undefined);
    assert.equal(m.bytes, undefined);
  });

  test('/wire POST 后 GET 取回载荷并记录 posted 长度', async () => {
    const session = 'test-wire';
    const payload = Buffer.from('["plate-01.ts@0.4"]', 'utf8');
    const post = await fetch(`${base}/wire`, { method: 'POST', headers: { 'X-Replay-Session': session }, body: payload });
    assert.equal(post.status, 200);
    const get = await fetch(`${base}/wire`, { headers: { 'X-Replay-Session': session } });
    assert.equal(get.status, 200);
    const got = Buffer.from(await get.arrayBuffer());
    assert.ok(got.equals(payload));
    const m = await (await fetch(`${base}/meters`, { headers: { 'X-Replay-Session': session } })).json();
    assert.deepEqual(m.posted, [payload.length]);
  });

  test('目录穿越被拒绝', async () => {
    const r1 = await fetch(`${base}/sample/../../package.json`);
    assert.ok([403, 404].includes(r1.status));
    const r2 = await fetch(`${base}/sample/%2e%2e%2f%2e%2e%2fpackage.json`);
    assert.ok([403, 404].includes(r2.status));
  });
});

describe('经真实 HTTP 的冷开全流程（页面同款读取路径）', () => {
  test('A 卷：computeRoll 走服务器 fetch，计量恰为 19722 字节 / 17 次响应，清单匹配样机', async () => {
    const session = 'cold-flow-A';
    const headers = { 'X-Replay-Session': session };
    const manifestResp = await fetch(`${base}/sample/A/input.json`, { headers, cache: 'no-store' });
    const manifestText = await manifestResp.text();
    const manifest = JSON.parse(manifestText);
    const readText = async (rel) => {
      const r = await fetch(`${base}/sample/A/${rel.split('/').map(encodeURIComponent).join('/')}`, { headers });
      assert.equal(r.status, 200, rel);
      return r.text();
    };
    const result = await computeRoll(manifest, readText, { manifestBytes: Buffer.byteLength(manifestText) });
    assert.equal(result.added.length, 216);
    assert.equal(result.retired.length, 216);
    assert.equal(result.totalBytes, 19722);

    const meter = await (await fetch(`${base}/meters`, { headers })).json();
    assert.equal(meter.reads, 17); // input.json + 8 个活动分件 × 2 个响应体
    assert.equal(meter.bytes, 19722);
    assert.ok(meter.bytes <= 21 * 1024);

    const recAdded = JSON.parse(await (await fetch(`${base}/sample/record-A/added.json`)).text());
    assert.deepEqual(result.added, recAdded);
  });

  test('B 卷：同一流程计量同为 19722，但核算清单暴露差异（181/228）', async () => {
    const session = 'cold-flow-B';
    const headers = { 'X-Replay-Session': session };
    const manifest = JSON.parse(await (await fetch(`${base}/sample/B/input.json`, { headers })).text());
    const readText = async (rel) => (await fetch(`${base}/sample/B/${rel}`, { headers })).text();
    const result = await computeRoll(manifest, readText, { manifestBytes: 2036 });
    assert.equal(result.totalBytes, 19722);
    assert.equal(result.added.length, 181);
    assert.equal(result.retired.length, 228);
    const meter = await (await fetch(`${base}/meters`, { headers })).json();
    assert.equal(meter.bytes, 19722);
  });
});
