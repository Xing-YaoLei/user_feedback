// 端到端协议测试：启动真实 HTTP 服务器，按 sample/说明.md 的 /air 契约
// 完整跑一遍 A、B 两带六封交换，并用同一套 DSP 校验回执与累计金标。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { createServer } from '../lib/server.js';
import {
  createSourceBuffer,
  applyWrites,
  cumulativeFrames,
  renderPcm,
  concatBytes,
} from '../lib/dsp.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SAMPLE = path.join(ROOT, 'sample');
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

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

async function jget(url, headers) {
  const res = await fetch(url, { headers });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, headers: res.headers, json, text };
}

async function jpost(url, body, contentType) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': contentType || 'application/octet-stream' },
    body,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 错误体可能是纯文本 */ }
  return { status: res.status, json, text };
}

/** 与 public/app.js 完全同构的客户端流程，返回每封记录与累计 PCM。 */
async function runClient(band) {
  const head = await (await fetch(`${base}/${band}/input.json`)).json();
  const opened = await jget(`${base}/air/${band}`);
  assert.equal(opened.status, 200);
  assert.equal(typeof opened.json.session, 'string');
  assert.equal(opened.json.cut, 0);
  assert.ok(opened.json.input.writes && opened.json.input.sealed);

  const golden = JSON.parse(fs.readFileSync(path.join(SAMPLE, `record-${band.toLowerCase()}`, 'receipt.json'), 'utf8'));
  const src = createSourceBuffer(head.frames);
  let take = opened.json.input;
  let prevC = 0;
  const chunks = [];
  const rows = [];

  for (let k = 0; k < head.phases.length; k++) {
    applyWrites(src, take.writes);
    const C = cumulativeFrames(take.sealed);
    const chunk = renderPcm(src, prevC, C, head.phaseShift);
    chunks.push(Buffer.from(chunk));

    const post = await jpost(`${base}/air/next/${opened.json.session}`, chunk);
    assert.equal(post.status, 200, `第${k + 1}封 POST 应 200：${post.text}`);

    const receipt = await jget(`${base}/air/receipt/${opened.json.session}`);
    assert.equal(receipt.status, 200);
    const serverRow = receipt.json[k];
    assert.ok(serverRow, `回执应包含第${k + 1}行`);
    assert.equal(serverRow[0], chunk.length, '回执字节数');
    assert.equal(serverRow[1], sha256(chunk), '回执单封指纹');
    rows.push({ k, C, chunkBytes: chunk.length, chunkHash: sha256(chunk), serverRow, post: post.json });

    if (k === head.phases.length - 1) {
      assert.equal(post.json.done, true, '最后一封响应必须带 done');
    } else {
      assert.equal(post.json.cut, k + 1, '响应 cut 指向下一封序号');
      assert.ok(post.json.input.writes, '响应必须随回执放出下一封素材');
      take = post.json.input;
    }
    prevC = C;
  }

  const receipt = await jget(`${base}/air/receipt/${opened.json.session}`);
  assert.equal(receipt.json.length, 6, '恰好六封回执');

  const cumulative = concatBytes(chunks);
  const cumHashes = [];
  let acc = new Uint8Array(0);
  for (let k = 0; k < 6; k++) {
    acc = concatBytes([acc, chunks[k]]);
    cumHashes.push(sha256(acc));
  }
  return { head, session: opened.json.session, chunks, rows, cumulative, cumHashes, golden };
}

test('健康检查与页面/静态资源可访问', async () => {
  const health = await jget(`${base}/health`);
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);

  const page = await jget(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(page.text, /两路校准带收音台/);
  assert.match(page.text, /\/app\.js/);

  const appJs = await jget(`${base}/app.js`);
  assert.equal(appJs.status, 200);
  assert.match(appJs.headers.get('content-type'), /javascript/);

  const dsp = await jget(`${base}/lib/dsp.js`);
  assert.equal(dsp.status, 200);
  assert.match(dsp.text, /export function renderPcm/);

  const headA = await jget(`${base}/A/input.json`);
  assert.equal(headA.status, 200);
  assert.equal(headA.json.phaseShift, 3);
  assert.equal(headA.json.frames, 1025);
  assert.equal(headA.json.phases.length, 6);

  const sampleDoc = await jget(`${base}/sample/record-A/receipt.json`);
  assert.equal(sampleDoc.status, 200);
  assert.equal(sampleDoc.json.result.length, 6);
});

test('CORS 与预检：允许任意源（可对接 sample/replay.py 式页面/源站）', async () => {
  const opt = await fetch(`${base}/air/A`, { method: 'OPTIONS' });
  assert.equal(opt.status, 204);
  assert.equal(opt.headers.get('access-control-allow-origin'), '*');
  const get = await jget(`${base}/air/A`);
  assert.equal(get.headers.get('access-control-allow-origin'), '*');
});

test('A 带完整六封交换：POST 体即新增 PCM，累计指纹命中 record-A 金标', async () => {
  const client = await runClient('A');
  assert.deepEqual(client.rows.map((r) => r.chunkBytes), [576, 900, 908, 1336, 1124, 1300]);
  assert.deepEqual(client.cumHashes, client.golden.result);
  assert.equal(sha256(client.cumulative), '9cc70eed23cadbfe2c0ba4cce1cd2c153806a0927f85c4f8f061fa59fe2cba82');
  assert.equal(client.cumulative.length, 6144);

  // done 之后再 POST 必须 409 closed；未知会话回执 404、POST 409。
  const extra = await jpost(`${base}/air/next/${client.session}`, Buffer.from([0]));
  assert.equal(extra.status, 409);
  assert.equal(extra.text, 'closed');
  const unknownReceipt = await jget(`${base}/air/receipt/does-not-exist`);
  assert.equal(unknownReceipt.status, 404);
  const unknownPost = await jpost(`${base}/air/next/does-not-exist`, Buffer.from([0]));
  assert.equal(unknownPost.status, 409);
});

test('B 带完整六封交换：修正改录/分块后与 A 金标逐封相同，且不等于旧 B 记录', async () => {
  const A = await runClient('A');
  const B = await runClient('B');
  assert.deepEqual(B.cumHashes, A.golden.result, 'B 的六封累计指纹必须等于 A 金标');
  assert.deepEqual(B.cumHashes, A.cumHashes, 'A/B 两路输出逐封一致');
  assert.ok(Buffer.from(B.cumulative).equals(Buffer.from(A.cumulative)), '六封拼接 PCM 逐字节相同');
  const oldB = B.golden.result;
  for (let k = 0; k < 6; k++) assert.notEqual(B.cumHashes[k], oldB[k], `B 第${k + 1}封不应复现旧样机错误`);

  // 两个会话相互独立：各自回执都是 6 行，且会话 token 不同。
  assert.notEqual(A.session, B.session);
  const ra = await jget(`${base}/air/receipt/${A.session}`);
  const rb = await jget(`${base}/air/receipt/${B.session}`);
  assert.equal(ra.json.length, 6);
  assert.equal(rb.json.length, 6);
  assert.deepEqual(ra.json.map((r) => r[0]), rb.json.map((r) => r[0]));
});

test('路径安全：目录穿越无法读取项目根或样本目录之外的文件', async () => {
  const rawGet = (rawPath) => new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path: rawPath, method: 'GET' }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });

  // 未编码的 ../ 会被 HTTP 客户端规范化为 /package.json → 落到 public/ 下不存在 → 404。
  const normalized = await rawGet('/sample/../package.json');
  assert.equal(normalized.status, 404);
  assert.doesNotMatch(normalized.body, /pro213-two-band-radio-console/);

  // 编码穿越：/A/..%2F..%2Fpackage.json 解码后试图逃出 sample/A。
  const encA = await rawGet('/A/..%2F..%2Fpackage.json');
  assert.equal(encA.status, 404);
  assert.doesNotMatch(encA.body, /pro213-two-band-radio-console/);

  // /lib 别名同样不能穿越到项目根的 server.js。
  const encLib = await rawGet('/lib/..%2Fserver.js');
  assert.equal(encLib.status, 404);

  // 合法的样本文件仍可读取。
  const ok = await rawGet('/A/input.json');
  assert.equal(ok.status, 200);
  assert.match(ok.body, /phaseShift/);
});
